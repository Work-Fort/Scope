// SPDX-License-Identifier: Apache-2.0

//go:build linux

package deviced

import (
	"context"
	"errors"
	"log"
	"math/rand/v2"
	"net"
	"os"
	"os/exec"
	"slices"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/sentinelv1"
)

const (
	// late is how far past its time a restart may be and still be on time. After that the
	// computer was asleep or offline, and people get a new notice.
	late = 2 * time.Minute
	// grace is how long that notice is, as for an urgent restart.
	grace = 15 * time.Minute
	// fresh is how old the Fort's last word may be when the computer restarts by itself.
	fresh = time.Minute
	// checkEvery is how often the computer looks for updates.
	checkEvery = 6 * time.Hour
	// tick is the longest wait. Timers stand still while a laptop sleeps.
	tick = 30 * time.Second
)

// daemon is the service of an enrolled computer.
type daemon struct {
	store    store
	client   *client
	machine  *machine
	packages packages // nil: it can't update this system
	now      func() time.Time
	reboot   func(context.Context) error
	// wall writes to all open terminals.
	wall func(ctx context.Context, text string) error
	// isDesktop: the process at the other end of the socket is WorkFort Desktop.
	isDesktop func(peer) bool
	scope     func(context.Context) *sentinelv1.ScopeClientInfo
	find      func(program string) string
	poll      time.Duration

	wake chan struct{}
	stop <-chan struct{}
	work sync.WaitGroup

	mu      sync.Mutex // guards what follows, never held during a request or a program
	e       *enrollment
	key     deviceKey
	ops     []*operation
	updates updateCheck
	working bool

	online    bool
	failures  int
	contacted time.Time // the Fort's last word
	next      time.Time // check-in
	paused    []string
	// unknown: the Fort asks about an operation that nothing is known of here.
	unknown bool
	actions []*sentinelv1.PendingAction

	notices []*sentinelv1.RestartNotice
	// shown is how each notice reached people, by its key.
	shown map[string]*showing
	// decided is what a person chose and the Fort hasn't heard yet.
	decided  *sentinelv1.RestartDecision
	restart  bool      // now, as a person wants it
	quiet    time.Time // no restart before, after one that didn't work
	conns    map[*conn]bool
	closed   bool // no more of them
	lastSent *sentinelv1.LocalDeviceStatus
}

// showing is how one notice, for one time, reached people.
type showing struct {
	channel sentinelv1.NoticeDeliveryChannel
	told    sentinelv1.NoticeDeliveryChannel // the Fort
	warned  time.Duration                    // before the restart, in the terminals
	until   time.Time                        // the new time, if the first one was missed
}

// updateCheck is the last look for updates.
type updateCheck struct {
	Tried     time.Time                     `json:"tried,omitzero"`
	Result    sentinelv1.PackageCheckResult `json:"result,omitempty"`
	Succeeded time.Time                     `json:"succeeded,omitzero"`
	Installed *int32                        `json:"installed,omitempty"`
	Pending   *int32                        `json:"pending,omitempty"`
	Security  *int32                        `json:"security,omitempty"`
}

// Serve runs until ctx ends or the Fort released the computer.
func Serve(ctx context.Context, listener func() (*net.UnixListener, error)) error {
	m := thisMachine()
	d := newDaemon(store{stateDir}, newClient(transport(nil), wallClock), m)
	d.packages = packagesOf(m, stateDir)
	unlock, err := d.store.lock()
	if err != nil {
		return err
	}
	defer unlock()
	return d.run(ctx, listener)
}

func newDaemon(s store, c *client, m *machine) *daemon {
	return &daemon{store: s, client: c, machine: m, now: c.now, reboot: rebootNow, wall: writeWall, isDesktop: isDesktop, scope: m.scopeClient,
		find: findProgram, poll: 2 * time.Second, wake: make(chan struct{}, 1), shown: map[string]*showing{}, conns: map[*conn]bool{}}
}

// findProgram looks in the folders that only root changes.
func findProgram(name string) string {
	for _, dir := range []string{"/usr/bin/", "/usr/sbin/"} {
		if _, err := os.Stat(dir + name); err == nil {
			return dir + name
		}
	}
	return "/usr/bin/" + name
}

// rebootNow leaves the computer on while a program asks for that, such as a package
// manager that somebody started by hand.
func rebootNow(ctx context.Context) error {
	out, code, err := runProgram(ctx, "systemctl", "--check-inhibitors=yes", "reboot")
	if err == nil && code != 0 {
		err = errors.New(clean(string(out)))
	}
	return err
}

func writeWall(ctx context.Context, text string) error {
	c := exec.CommandContext(ctx, "/usr/bin/wall", text)
	c.Env = fixedEnv
	return c.Run()
}

func (d *daemon) nudge() {
	select {
	case d.wake <- struct{}{}:
	default:
	}
}

func (d *daemon) stopping() bool {
	select {
	case <-d.stop:
		return true
	default:
		return false
	}
}

// change changes an operation, and is on the disk when it returns.
func (d *daemon) change(o *operation, f func()) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	f()
	return d.keep()
}

// keep writes the operations. With the lock.
func (d *daemon) keep() error {
	err := d.store.save(operationsFile, d.ops)
	if err != nil {
		log.Printf("the operations can't be saved: %v", err)
	}
	return err
}

func (d *daemon) run(ctx context.Context, listener func() (*net.UnixListener, error)) error {
	d.stop = ctx.Done()
	e, key, err := d.store.enrollment()
	if err != nil || e == nil {
		return err
	}
	d.e, d.key = e, key
	l, err := listener()
	if err != nil {
		return err
	}
	defer l.Close()
	d.work.Go(func() { d.accept(l) })
	defer func() {
		l.Close()
		d.hangUp()
		d.work.Wait()
	}()
	d.show(ctx)

	for try := 0; d.e.Phase == pending; try++ {
		// The socket shows what is known meanwhile.
		e := *d.e
		_, err := settle(ctx, d.client, d.store, &e, d.key)
		d.mu.Lock()
		d.e = &e
		d.mu.Unlock()
		if err != nil {
			log.Printf("the enrollment isn't settled: %v", err)
			if !pause(ctx, backoff(try)) {
				return nil
			}
		}
	}
	if d.e.Phase == "" {
		return nil // the Fort didn't take it
	}
	if _, err := d.store.load(operationsFile, &d.ops); err != nil {
		// Without them it isn't known what ran. The Fort asks about what it knows.
		log.Print(err)
	}
	if _, err := d.store.load(checkFile, &d.updates); err != nil {
		log.Print(err)
	}
	for ctx.Err() == nil {
		over, err := d.step(ctx)
		if over || err != nil {
			return err
		}
		d.show(ctx)
		t := time.NewTimer(d.wait())
		select {
		case <-ctx.Done():
		case <-d.wake:
		case <-t.C:
		}
		t.Stop()
	}
	return nil
}

// wait is until something is due.
func (d *daemon) wait() time.Duration {
	d.mu.Lock()
	defer d.mu.Unlock()
	w := tick
	until := func(t time.Time) {
		if !t.IsZero() {
			w = min(w, max(t.Sub(d.now()), 100*time.Millisecond))
		}
	}
	until(d.next)
	if n, at := d.due(); n != nil && at.After(d.now()) {
		until(at)
	}
	if d.online && slices.ContainsFunc(d.ops, func(o *operation) bool { return o.State == sentinelv1.OperationRunning }) {
		w = min(w, 5*time.Second) // its output
	}
	return w
}

// step does what is due. over: the computer isn't enrolled any more.
func (d *daemon) step(ctx context.Context) (over bool, err error) {
	if d.e.Phase == released {
		return d.leave(ctx)
	}
	d.mu.Lock()
	due := !d.now().Before(d.next) || d.decided != nil
	d.mu.Unlock()
	if due {
		d.contact(ctx)
	} else if d.isOnline() {
		if err := d.report(ctx); err != nil {
			d.lost(err)
		}
	}
	if d.e.Phase == released {
		return d.leave(ctx)
	}
	d.take(ctx)
	d.maybeRestart(ctx)
	return false, nil
}

func (d *daemon) isOnline() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.online
}

// leave ends the enrollment that the Fort released: nothing new starts, and an installation
// that runs finishes first. There are no managed shells yet that would have to be stopped.
func (d *daemon) leave(ctx context.Context) (over bool, err error) {
	d.mu.Lock()
	d.actions, d.notices, d.decided, d.restart = nil, nil, nil, false
	busy := d.working || slices.ContainsFunc(d.ops, func(o *operation) bool { return o.alive() })
	waiting := d.now().Before(d.next)
	d.mu.Unlock()
	if busy || waiting {
		return false, nil
	}
	if err := acknowledge(ctx, d.client, d.store, d.e, d.key); err != nil {
		d.lost(err)
		return false, nil
	}
	log.Printf("%s released this computer", d.e.FortName)
	return true, nil
}

var errReleased = errors.New("the Fort released this computer")

// ask makes a request with the credential, and renews that one when it is time.
func (d *daemon) ask(ctx context.Context, path string, in, out sentinelv1.Message) error {
	if d.e.Credential == "" || !d.now().Add(d.client.offset).Before(d.e.RenewBefore) {
		if err := d.renew(ctx); err != nil && (errors.Is(err, errReleased) || d.e.Credential == "") {
			return err
		}
	}
	err := d.client.call(ctx, d.e, d.key, path, d.e.Credential, in, out)
	if !refused(err, "device_credential_expired") {
		return err
	}
	if err := d.renew(ctx); err != nil {
		return err
	}
	return d.client.call(ctx, d.e, d.key, path, d.e.Credential, in, out)
}

func (d *daemon) renew(ctx context.Context) error {
	release, err := renew(ctx, d.client, d.e, d.key)
	if err != nil {
		return err
	}
	if release {
		d.letGo()
		return errReleased
	}
	return d.store.save(enrollmentFile, d.e)
}

// letGo keeps that the Fort released the computer. Its authority ends here.
func (d *daemon) letGo() {
	d.mu.Lock()
	d.e.Phase, d.e.Credential = released, ""
	d.mu.Unlock()
	if err := d.store.save(enrollmentFile, d.e); err != nil {
		log.Print(err)
	}
	d.mu.Lock()
	d.next, d.failures = time.Time{}, 0
	d.mu.Unlock()
}

// lost notes that the Fort can't be reached, or makes no sense.
func (d *daemon) lost(err error) {
	if errors.Is(err, errReleased) {
		return
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.online || d.failures == 0 {
		log.Printf("no connection to the Fort: %v", err)
	}
	d.online = false
	wait := max(backoff(d.failures), 5*time.Second)
	d.failures++
	d.next = d.now().Add(wait + rand.N(wait/4+1))
}

// contact tells the Fort what is new, and hears what it wants.
func (d *daemon) contact(ctx context.Context) {
	if err := d.sendDecision(ctx); err != nil {
		d.lost(err)
		return
	}
	if err := d.report(ctx); err != nil {
		d.lost(err)
		return
	}
	facts, err := d.machine.facts(ctx, d.now())
	if err != nil {
		log.Print(err)
	}
	facts.DaemonVersion = Version
	facts.ScopeClient = d.scope(ctx)
	d.mu.Lock()
	if d.packages != nil {
		partial := d.packages.partial()
		facts.SupportsPartialSecurityUpdates = &partial
		facts.Packages = d.updates.summary(d.packages.kind())
	}
	in := &sentinelv1.CheckInRequest{Facts: facts, ReportedPosture: d.machine.posture(facts.OsFamily)}
	for _, o := range d.ops {
		if o.Taken {
			in.Operations = append(in.Operations, &sentinelv1.OperationStatus{OperationId: o.ID, NormalizedActionSha256: o.SHA256, State: o.State})
		}
	}
	type said struct {
		*showing
		channel sentinelv1.NoticeDeliveryChannel
	}
	var news []said
	for _, n := range d.notices {
		if s := d.shown[noticeKey(n)]; s != nil && s.channel != s.told {
			in.NoticeDeliveries = append(in.NoticeDeliveries, &sentinelv1.NoticeDelivery{NoticeId: n.NoticeId, DeliveryChannel: s.channel})
			news = append(news, said{s, s.channel})
		}
	}
	d.mu.Unlock()

	var out sentinelv1.CheckInResponse
	if err := d.ask(ctx, checkInPath, in, &out); err != nil {
		d.lost(err)
		return
	}
	if r := out.Release; r != nil {
		if r.EnrollmentGeneration == d.e.Generation {
			d.letGo()
		} else {
			d.lost(errors.New("the release is for another enrollment"))
		}
		return
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, s := range news {
		s.told = s.channel
	}
	d.online, d.failures, d.contacted = true, 0, d.now()
	d.next = d.now().Add(time.Duration(min(max(out.NextCheckInSeconds, 1), 3600)) * time.Second)
	d.paused, d.actions, d.notices = out.PausedRolloutIds, out.PendingActions, out.RestartNotices
	d.ops = slices.DeleteFunc(d.ops, func(o *operation) bool {
		gone := o.ended() && o.Reported && slices.Contains(out.AcknowledgedOperationIds, o.ID) ||
			// Never started, and not wanted any more.
			!o.Taken && !slices.ContainsFunc(out.PendingActions, func(p *sentinelv1.PendingAction) bool { return p.OperationId == o.ID })
		if gone {
			_ = os.Remove(o.file(d.store))
		}
		return gone
	})
	d.unknown = slices.ContainsFunc(out.ReconcileOperationIds, func(id string) bool {
		return !slices.ContainsFunc(d.ops, func(o *operation) bool { return o.ID == id })
	})
	if d.unknown {
		log.Print("the Fort asks about an operation that this computer doesn't know, so it takes no other")
	}
	for _, o := range d.ops {
		if slices.Contains(out.ReconcileOperationIds, o.ID) {
			o.Reported, o.look = false, time.Time{}
			d.nudge()
		}
	}
	_ = d.keep()
}

// report sends what the Fort doesn't know yet about the operations.
func (d *daemon) report(ctx context.Context) error {
	d.mu.Lock()
	ops := slices.Clone(d.ops)
	d.mu.Unlock()
	for _, o := range ops {
		for more := true; more && ctx.Err() == nil; {
			var err error
			if more, err = d.reportOne(ctx, o); err != nil {
				return err
			}
		}
	}
	return nil
}

func (d *daemon) reportOne(ctx context.Context, o *operation) (more bool, err error) {
	d.mu.Lock()
	if !o.Taken || o.State == sentinelv1.OperationClaimed {
		d.mu.Unlock()
		return false, nil
	}
	if info, err := os.Stat(o.file(d.store)); err == nil && o.cut(info.Size()) {
		if err := d.keep(); err != nil { // a chunk that was sent never changes
			d.mu.Unlock()
			return false, nil
		}
	}
	if o.Reported && int(o.Sent) >= len(o.Ends) {
		d.mu.Unlock()
		return false, nil
	}
	chunks, err := o.chunks(d.store, 16)
	if err != nil {
		log.Printf("the output of an operation can't be read: %v", err)
		o.Sent = int64(len(o.Ends))
	}
	state := o.State
	in := o.result(d.e.Generation, chunks)
	d.mu.Unlock()

	var out sentinelv1.ReportResultResponse
	err = d.ask(ctx, resultPath, in, &out)
	var no *refusal
	d.mu.Lock()
	defer d.mu.Unlock()
	switch {
	case errors.As(err, &no) && no.status == 409:
		log.Printf("the Fort doesn't take the result of an operation: %v", err)
		o.Sent = int64(len(o.Ends))
	case err != nil:
		return false, err
	default:
		sent := o.Sent
		if n := out.NextOutputSequence - 1; n >= 0 && n <= int64(len(o.Ends)) {
			o.Sent = n
		}
		more = o.Sent > sent && int(o.Sent) < len(o.Ends)
		if n := out.RestartNotice; n != nil {
			d.replace(n)
		}
	}
	if o.State == state {
		o.Reported = true
	}
	return more, d.keep()
}

// replace puts in a newer notice. With the lock.
func (d *daemon) replace(n *sentinelv1.RestartNotice) {
	d.notices = append(slices.DeleteFunc(d.notices, func(old *sentinelv1.RestartNotice) bool { return old.NoticeId == n.NoticeId }), n)
}

// take starts the next thing to do, one at a time.
func (d *daemon) take(ctx context.Context) {
	d.mu.Lock()
	if d.working {
		d.mu.Unlock()
		return
	}
	now, boot := d.now(), d.machine.bootID()
	// First what isn't over.
	for _, o := range d.ops {
		restarted := o.State == sentinelv1.OperationWaitingForRestart && boot != "" && boot != o.PreBoot
		if restarted || o.open() && !now.Before(o.look) {
			d.start(ctx, func() { d.examine(ctx, o) })
			d.mu.Unlock()
			return
		}
	}
	unsure := slices.ContainsFunc(d.ops, (*operation).open)
	if !d.online || unsure || d.unknown || d.restart {
		d.mu.Unlock()
		return
	}
	next := slices.IndexFunc(d.actions, func(p *sentinelv1.PendingAction) bool {
		return !slices.Contains(d.paused, p.RolloutId) && !slices.ContainsFunc(d.ops, func(o *operation) bool {
			return o.ID == p.OperationId && o.State != sentinelv1.OperationClaimed
		}) && d.fits(p)
	})
	// One that was taken and never started, if the Fort still has it.
	claimed := slices.IndexFunc(d.ops, func(o *operation) bool {
		return o.Taken && o.State == sentinelv1.OperationClaimed && !slices.Contains(d.paused, o.Rollout)
	})
	if next < 0 && claimed < 0 {
		if d.packages != nil && now.Sub(d.updates.Tried) >= d.updates.every() {
			d.start(ctx, func() { d.look(ctx) })
		}
		d.mu.Unlock()
		return
	}
	var o *operation
	known := false
	if claimed >= 0 {
		o, known = d.ops[claimed], true
	} else {
		p := d.actions[next]
		if at := slices.IndexFunc(d.ops, func(o *operation) bool { return o.ID == p.OperationId }); at >= 0 {
			o, known = d.ops[at], true
		} else {
			o = &operation{ID: p.OperationId, Rollout: p.RolloutId, Action: &action{p.NormalizedAction}, SHA256: p.NormalizedActionSha256,
				State: sentinelv1.OperationClaimed, PreBoot: boot}
			d.ops = append(d.ops, o)
		}
	}
	err := d.keep()
	d.mu.Unlock()
	if err != nil {
		return // nothing runs that isn't on the disk
	}
	d.claim(ctx, o, known)
}

// fits: what the Fort wants is what it signed up for.
func (d *daemon) fits(p *sentinelv1.PendingAction) bool {
	sum, err := sentinelv1.Digest(p.NormalizedAction)
	if err != nil || p.OperationId == "" || p.NormalizedAction.GetAction() == nil || sum != p.NormalizedActionSha256 {
		log.Print("an action of the Fort doesn't match its digest, and is left alone")
		return false
	}
	return true
}

// claim asks the Fort right before the start, and starts. known: it was on the disk before.
func (d *daemon) claim(ctx context.Context, o *operation, known bool) {
	var out sentinelv1.ClaimActionResponse
	err := d.ask(ctx, claimPath, &sentinelv1.ClaimActionRequest{EnrollmentGeneration: d.e.Generation, OperationId: o.ID, NormalizedActionSha256: o.SHA256}, &out)
	d.mu.Lock()
	defer d.mu.Unlock()
	drop := func() {
		d.ops = slices.DeleteFunc(d.ops, func(x *operation) bool { return x == o })
		d.actions = slices.DeleteFunc(d.actions, func(p *sentinelv1.PendingAction) bool { return p.OperationId == o.ID })
		_ = d.keep()
	}
	var no *refusal
	switch op := out.Operation; {
	case errors.As(err, &no) && no.status >= 400 && no.status < 500:
		drop()
		return
	case err != nil:
		if !errors.Is(err, errReleased) {
			d.online, d.next = false, d.now().Add(5*time.Second)
		}
		return
	case op.GetOperationId() != o.ID || op.GetNormalizedActionSha256() != o.SHA256 || op.GetEnrollmentGeneration() != d.e.Generation:
		log.Print("the Fort answered with another operation, which is left alone")
		drop()
		return
	case out.AlreadyClaimed && !known:
		// This computer took it, and lost what it knew about it.
		o.Taken = true
		o.becomes(sentinelv1.OperationUncertain)
		_ = d.keep()
		d.nudge()
		return
	}
	o.Taken = true
	if d.keep() != nil {
		return
	}
	d.start(ctx, func() { d.perform(ctx, o) })
}

// start runs something long. With the lock, and only one at a time.
func (d *daemon) start(ctx context.Context, f func()) {
	d.working = true
	d.work.Go(func() {
		f()
		d.mu.Lock()
		d.working = false
		d.mu.Unlock()
		if ctx.Err() == nil {
			d.nudge()
		}
	})
}

// look looks for updates.
func (d *daemon) look(ctx context.Context) {
	all, security, err := d.packages.check(ctx)
	installed := d.installed(ctx)
	if ctx.Err() != nil {
		return
	}
	number := func(n int) *int32 { v := int32(n); return &v }
	d.mu.Lock()
	defer d.mu.Unlock()
	now := d.now()
	d.updates.Tried, d.updates.Installed = now, installed
	if err != nil {
		log.Printf("looking for updates: %v", err)
		d.updates.Result = sentinelv1.CheckFailed
	} else {
		d.updates.Result, d.updates.Succeeded, d.updates.Pending, d.updates.Security = sentinelv1.CheckSucceeded, now, number(all), nil
		if security != nil {
			d.updates.Security = number(*security)
		}
	}
	if err := d.store.save(checkFile, d.updates); err != nil {
		log.Print(err)
	}
	d.next = now
}

// every is sooner after one that didn't work.
func (u updateCheck) every() time.Duration {
	if u.Result == sentinelv1.CheckFailed {
		return checkEvery / 12
	}
	return checkEvery
}

func (u updateCheck) summary(kind sentinelv1.PackageManager) *sentinelv1.PackageInventorySummary {
	return &sentinelv1.PackageInventorySummary{PackageManager: kind, InstalledCount: u.Installed, PendingUpdateCount: u.Pending,
		PendingSecurityUpdateCount: u.Security, LastCheckResult: u.Result, LastUpdateCheckAt: sentinelv1.At(u.Succeeded)}
}
