// SPDX-License-Identifier: Apache-2.0

//go:build linux

package deviced

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/sentinelv1"
)

// A restart is always announced, also one that nobody can put off. What the Fort hears about
// that is how the notice was shown, and not that somebody read it.

// Version is this program's.
var Version = "dev"

// noticeKey: a notice for another time is a new one to people.
func noticeKey(n *sentinelv1.RestartNotice) string {
	return n.NoticeId + "\n" + sentinelv1.Time(n.ScheduledAt).String()
}

// due is the next restart and its time here. With the lock.
func (d *daemon) due() (*sentinelv1.RestartNotice, time.Time) {
	var first *sentinelv1.RestartNotice
	var at time.Time
	for _, n := range d.notices {
		t := sentinelv1.Time(n.ScheduledAt)
		if t.IsZero() {
			continue
		}
		if s := d.shown[noticeKey(n)]; s != nil && s.until.After(t) {
			t = s.until
		}
		if c := d.decided; c != nil && c.NoticeId == n.NoticeId && c.Choice == sentinelv1.ChoiceDefer {
			t = c.DeferUntil.AsTime()
		}
		if first == nil || t.Before(at) {
			first, at = n, t
		}
	}
	return first, at
}

// allowed checks a decision against the notice that people see, whose time is at.
func allowed(n *sentinelv1.RestartNotice, at time.Time, c *sentinelv1.RestartDecision) error {
	switch {
	case n == nil || c.NoticeId != n.NoticeId:
		return errors.New("the notice isn't the current one")
	case c.Choice == sentinelv1.ChoiceRestartNow && c.DeferUntil == nil:
		return nil
	case c.Choice != sentinelv1.ChoiceDefer || c.DeferUntil == nil:
		return errors.New("the decision makes no sense")
	case n.UrgentNoDeferral || n.DeferUntil == nil:
		return errors.New("this restart can't be put off")
	case !c.DeferUntil.AsTime().After(at) || c.DeferUntil.AsTime().After(n.DeferUntil.AsTime()):
		return errors.New("the restart can't be put off to then")
	}
	return nil
}

// decide takes the decision of somebody at the computer. It counts here at once, also
// without a connection: the notice allows it.
func (d *daemon) decide(ctx context.Context, p peer, c *sentinelv1.RestartDecision) error {
	if p.uid != 0 {
		// Every program may open the socket, but only people who are here decide.
		sessions, err := d.machine.sessions(ctx)
		if err != nil {
			return err
		}
		if !slices.ContainsFunc(sessions, func(s session) bool { return s.here() && s.uid == p.uid }) {
			return errors.New("only somebody who is signed in at the computer decides")
		}
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	n, at := d.due()
	if d.e.Phase != enrolled {
		n = nil
	}
	if err := allowed(n, at, c); err != nil {
		return err
	}
	log.Printf("user %d decided about the restart: %s", p.uid, c.Choice)
	d.decided = c
	d.restart = c.Choice == sentinelv1.ChoiceRestartNow
	d.nudge()
	return nil
}

// sendDecision passes on what a person chose.
func (d *daemon) sendDecision(ctx context.Context) error {
	d.mu.Lock()
	c := d.decided
	d.mu.Unlock()
	if c == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	var out sentinelv1.RestartDecisionResponse
	err := d.ask(ctx, decisionPath, &sentinelv1.RestartDecisionRequest{Decision: c}, &out)
	var no *refusal
	d.mu.Lock()
	defer d.mu.Unlock()
	switch {
	case errors.As(err, &no) && no.status >= 400 && no.status < 500:
		log.Printf("the Fort doesn't take the decision about the restart: %v", err)
		d.restart = false
		d.next = d.now() // for the notice that counts
	case err != nil:
		return err
	case out.RestartNotice != nil:
		d.replace(out.RestartNotice)
	}
	if d.decided == c {
		d.decided = nil
	}
	return nil
}

// maybeRestart restarts the computer when it is time, and never into an installation.
func (d *daemon) maybeRestart(ctx context.Context) {
	d.mu.Lock()
	busy := d.working || slices.ContainsFunc(d.ops, func(o *operation) bool { return o.alive() })
	now := d.now()
	n, at := d.due()
	person, old := d.restart, now.Sub(d.contacted) > fresh
	// What a person wants needs no notice any more. Everybody else has seen one first.
	if busy || now.Before(d.quiet) || !person && (n == nil || d.shown[noticeKey(n)] == nil || now.Before(at) || !d.online && now.Before(d.next)) {
		d.mu.Unlock()
		return
	}
	if person && d.decided != nil && d.online {
		d.mu.Unlock()
		d.nudge() // the Fort hears it first, if it can
		return
	}
	d.mu.Unlock()

	if !person && now.Sub(at) > late && d.somebodyHere(ctx) {
		// The time went by while the computer slept or was offline.
		d.mu.Lock()
		if s := d.shown[noticeKey(n)]; s != nil {
			s.until, s.warned = now.Add(grace), 0
		}
		d.mu.Unlock()
		return
	}
	if !person && old {
		// Only the Fort's present word restarts a computer: it may have called it off, or
		// released the computer.
		d.contact(ctx)
		d.mu.Lock()
		again, at := d.due()
		stop := !d.online || again == nil || d.now().Before(at)
		d.mu.Unlock()
		if stop || d.e.Phase != enrolled {
			return
		}
	}
	log.Printf("restarting, as %s wants", d.e.FortName)
	err := d.reboot(ctx)
	d.mu.Lock()
	defer d.mu.Unlock()
	d.quiet = d.now().Add(time.Minute)
	if err != nil {
		log.Printf("the computer doesn't restart: %v", err)
	}
}

// somebodyHere is also true when nobody can tell.
func (d *daemon) somebodyHere(ctx context.Context) bool {
	sessions, err := d.machine.sessions(ctx)
	return err != nil || slices.ContainsFunc(sessions, session.here)
}

// show brings everybody up to date: the app, the file, and for a restart the terminals.
func (d *daemon) show(ctx context.Context) {
	d.announce(ctx)
	d.mu.Lock()
	defer d.mu.Unlock()
	st := d.status()
	if d.lastSent != nil && sentinelv1.Equal(st, d.lastSent) {
		return
	}
	d.lastSent = st
	if d.e.Phase != released { // else the folder is being cleared
		if err := d.store.publish(st); err != nil {
			log.Print(err)
		}
	}
	line, err := sentinelv1.Encode(st)
	if err != nil {
		log.Print(err)
		return
	}
	for c := range d.conns {
		c.offer(line)
	}
}

// announce sees to it that each notice reaches people as well as it can.
func (d *daemon) announce(ctx context.Context) {
	here := d.somebodyHere(ctx)
	d.mu.Lock()
	current := map[string]bool{}
	for _, n := range d.notices {
		current[noticeKey(n)] = true
		if d.shown[noticeKey(n)] == nil {
			s := &showing{}
			if now := d.now(); here && sentinelv1.Time(n.ScheduledAt).Sub(now) < time.Minute {
				s.until = now.Add(grace) // too late to save anything
			}
			d.shown[noticeKey(n)] = s
			d.next = d.now() // the Fort wants to know how
		}
	}
	n, at := d.due()
	for k := range d.shown {
		if !current[k] {
			delete(d.shown, k)
		}
	}
	if n == nil {
		d.mu.Unlock()
		return
	}
	s := d.shown[noticeKey(n)]
	desktop := false
	for c := range d.conns {
		desktop = desktop || c.desktop
	}
	if desktop {
		if s.channel != sentinelv1.DeliveryDesktop {
			s.channel, d.next = sentinelv1.DeliveryDesktop, d.now()
		}
		d.mu.Unlock()
		return
	}
	// A new notice, and again a quarter of an hour and a minute before.
	left := at.Sub(d.now())
	again := s.warned == 0 || left <= 15*time.Minute && s.warned > 15*time.Minute || left <= time.Minute && s.warned > time.Minute
	fort := d.e.FortName
	d.mu.Unlock()
	if !again || left <= 0 {
		return
	}
	channel := sentinelv1.DeliveryNone
	sessions, err := d.machine.sessions(ctx)
	terminals := err == nil && slices.ContainsFunc(sessions, func(s session) bool { return s.kind == "tty" || s.tty != "" })
	if terminals && d.wall(ctx, terminalNotice(fort, n, at, d.now())) == nil {
		channel = sentinelv1.DeliveryTerminalBestEffort
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	s.warned = left
	// One that the app showed stays so.
	if s.channel != channel && s.channel != sentinelv1.DeliveryDesktop {
		s.channel, d.next = channel, d.now()
	}
}

// terminalNotice has the words of the app's notice.
func terminalNotice(fort string, n *sentinelv1.RestartNotice, at, now time.Time) string {
	when := "Restart at " + at.Local().Format("15:04 on January 2")
	save := "Save your work."
	if n.UrgentNoDeferral || at.Sub(now) <= 15*time.Minute {
		when, save = "Restart in 1 minute", "Save your work now."
		if m := int((at.Sub(now) + 30*time.Second) / time.Minute); m > 1 {
			when = fmt.Sprintf("Restart in %d minutes", m)
		}
	}
	lines := []string{fort, when, strings.TrimSpace(sentence(n.Reason) + " " + save)}
	if n.UrgentNoDeferral {
		lines = append(lines, "This one cannot wait.")
	}
	return strings.Join(lines, "\n")
}

// sentence is the Fort's reason, which may be only some words.
func sentence(s string) string {
	s = clean(s)
	if s != "" && !strings.ContainsAny(s[len(s)-1:], ".!?") {
		s += "."
	}
	return s
}

// status is what everybody here may know. With the lock.
func (d *daemon) status() *sentinelv1.LocalDeviceStatus {
	if d.e.Phase == released || d.e.Phase == "" {
		return &sentinelv1.LocalDeviceStatus{} // no Fort has a say here any more
	}
	state := sentinelv1.DeviceOffline
	n, at := d.due()
	switch {
	case d.e.Phase == pending:
		state = sentinelv1.DeviceUnspecified
	case n != nil:
		state = sentinelv1.DeviceWaitingForRestart
	case d.online:
		state = sentinelv1.DeviceOnline
	}
	st := managedStatus(d.e, state)
	if n != nil {
		st.RestartNotice = sentinelv1.Clone(n)
		st.RestartNotice.Reason = sentence(n.Reason)
		st.RestartNotice.ScheduledAt = sentinelv1.At(at)
		st.RestartNotice.DeliveryChannel = d.shown[noticeKey(n)].get()
	}
	for _, o := range d.ops {
		if o.State != sentinelv1.OperationRunning {
			continue
		}
		a := &sentinelv1.LocalActivity{Kind: sentinelv1.ActivityUpdate, Summary: "Update"}
		if o.Action.GetDiagnostic() != nil {
			a.Kind, a.Summary = sentinelv1.ActivitySupport, "Support"
		}
		st.Activities = append(st.Activities, a)
	}
	return st
}

func (s *showing) get() sentinelv1.NoticeDeliveryChannel {
	if s == nil {
		return sentinelv1.DeliveryUnspecified
	}
	return s.channel
}

// installed counts the packages, or is nil.
func (d *daemon) installed(ctx context.Context) *int32 {
	argv := []string{"rpm", "--query", "--all"}
	if d.packages.kind() == sentinelv1.ManagerPacman {
		argv = []string{"pacman", "--query", "--quiet"}
	}
	out, code, err := d.machine.run(ctx, argv...)
	if err != nil || code != 0 {
		return nil
	}
	n := int32(bytes.Count(out, []byte("\n")))
	return &n
}

// Where packages put the desktop app.
var desktopPrograms = []string{"/usr/bin/workfort", "/usr/local/bin/workfort"}

// scopeClient is the installed desktop app, if there is one. What it says about newer
// versions isn't known here, so nothing is said about that.
func (m *machine) scopeClient(ctx context.Context) *sentinelv1.ScopeClientInfo {
	for _, program := range desktopPrograms {
		info, err := os.Lstat(m.path(program))
		if err != nil {
			continue
		}
		if m.client.path == program && m.client.changed.Equal(info.ModTime()) {
			return sentinelv1.Clone(m.client.info)
		}
		// It is asked as nobody, and only if it is root's: it has a whole browser in it.
		if st, ok := info.Sys().(*syscall.Stat_t); !ok || st.Uid != 0 || info.Mode().Perm()&0o022 != 0 || !info.Mode().IsRegular() {
			continue
		}
		ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		c := exec.CommandContext(ctx, program, "-version")
		c.Env = []string{"PATH=/usr/bin", "HOME=/", "LC_ALL=C.UTF-8"}
		c.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: 65534, Gid: 65534}}
		out, err := c.Output()
		if err != nil {
			return nil
		}
		m.client.path, m.client.changed, m.client.info = program, info.ModTime(), scopeInfo(string(out), m.family(m.osRelease()))
		return sentinelv1.Clone(m.client.info)
	}
	return nil
}

// scopeInfo reads what the app says with -version.
func scopeInfo(says string, family sentinelv1.OsFamily) *sentinelv1.ScopeClientInfo {
	f := strings.Fields(says)
	if len(f) < 2 || f[0] != "WorkFort" {
		return nil
	}
	out := &sentinelv1.ScopeClientInfo{ScopeClientVersion: &f[1]}
	channel := ""
	switch {
	case strings.Contains(says, "(direct download"):
		channel = "tarball"
	case family == sentinelv1.OsArch || family == sentinelv1.OsOmarchy:
		channel = "aur"
	default:
		return out
	}
	out.ScopeInstallChannel = &channel
	return out
}
