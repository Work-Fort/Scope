// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"errors"
	"fmt"
	"io"
	"log"
	"maps"
	"os"
	"slices"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// The requests, who may do what with them, and what each connected admin is told. Callers are
// named by the user ID of their socket and nothing else.

const (
	// keptPerAccount is how many ended requests are kept for each account, with their output:
	// this many approved ones and as many others.
	keptPerAccount = 100
	// clientQueue is how many lines wait for one slow client before it is dropped.
	clientQueue = 4096
	outputChunk = 64 * 1024
)

// Refusal is an error a client is told: a code for programs and a text for people.
type Refusal struct{ Code, Message string }

func refuse(code, message string) *Refusal { return &Refusal{code, message} }

type session struct {
	uid   uint32
	lines chan []byte // Closed when the service drops the session.
	runs  bool        // It asked to be told how approved requests go on.
}

// sent is the last time a finished was sent, and to which session.
type sent struct {
	at      time.Time
	session uint64
	times   int
}

// Service is the approver.
type Service struct {
	config   *Config
	host     string
	accounts Accounts
	// jobs are approved jobs, which start without asking.
	jobs *jobs
	// trusted is root; the user running the tests in tests.
	trusted uint32
	store   *store
	keys    *keyStore // Signs for the admins of this desktop.
	devices *Devices  // Whose signatures count here.
	// repeatFinished is how long to wait for a finished_ack before sending finished again.
	repeatFinished time.Duration
	// remoteChanged has something for the exchange with Flow to do.
	remoteNews chan struct{}

	mu          sync.Mutex // For all below.
	records     map[string]*record
	sessions    map[uint64]*session // Connected admins.
	nextSession uint64
	sent        map[string]sent
	// untold are the job runs whose agents couldn't be told yet, which was logged.
	untold  map[string]bool
	changed news
}

func audit(event string, r *record, detail any) {
	line := map[string]any{"event": event, "detail": detail}
	if r != nil {
		line["id"], line["requester"], line["uid"] = r.ID, r.Requester, r.UID
		line["argv"], line["cwd"], line["script_sha256"] = r.Argv, r.Target.Cwd, r.ScriptSHA256
		if r.Job != nil {
			line["job"], line["inputs"], line["details_sha256"] = r.Job.Name, r.Job.Inputs, r.DetailsSHA256
		}
	}
	auditLine(line)
}

// auditLine writes one JSON object per line to the journal. JSON escapes what an agent sent,
// so that it can't forge a line. A closed log must not stop the service.
func auditLine(line map[string]any) {
	b, err := encode(line)
	if err != nil {
		log.Printf("can't write an audit line: %v", err)
		return
	}
	_, _ = os.Stdout.Write(slices.Concat([]byte("audit "), b, []byte("\n")))
}

// readOutput is a part of a file with output. Empty at the end.
func readOutput(path string, offset uint64) ([]byte, *Refusal) {
	f, err := os.Open(path)
	if missing(err) {
		return []byte{}, nil // Nothing ran, so nothing was printed.
	}
	if err == nil {
		defer f.Close()
		data := make([]byte, outputChunk)
		var n int
		if n, err = f.ReadAt(data, int64(offset)); err == nil || errors.Is(err, io.EOF) {
			return data[:n], nil
		}
	}
	return nil, refuse("internal", "the output can't be read: "+cause(err).Error())
}

func frameLine(m wire.Message) []byte {
	b, err := wire.Encode(m)
	if err != nil {
		log.Printf("can't encode a message: %v", err)
		return nil
	}
	return b
}

// NewService opens the state folder and takes over what an earlier service left.
func NewService(c *Config, host string, accounts Accounts, trusted uint32) (*Service, error) {
	s := &Service{config: c, host: host, accounts: accounts, trusted: trusted,
		keys:    &keyStore{dir: join(c.StateDir, "device-keys"), trusted: trusted},
		devices: NewDevices(c.StateDir, trusted), repeatFinished: 30 * time.Second,
		remoteNews: make(chan struct{}, 1), records: map[string]*record{}, sessions: map[uint64]*session{},
		sent: map[string]sent{}, untold: map[string]bool{}}
	var err error
	if s.jobs, err = newJobs(c, accounts, trusted, s.remoteChanged); err != nil {
		return nil, err
	}
	var records []*record
	if s.store, records, err = openStore(c.StateDir, trusted); err != nil {
		return nil, err
	}
	s.recover(records)
	return s, nil
}

// recover takes over what an earlier run left. A used request never runs again.
func (s *Service) recover(records []*record) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, r := range records {
		s.recoverRemote(r)
		s.records[r.ID] = r
		switch r.Phase {
		case phaseApproved:
			s.end(r.ID, phaseNotRun, because("the service stopped before the command started"))
		case phaseStarted:
			s.end(r.ID, phaseCompleted, because("the service stopped while the command ran: how it ended is unknown, and it may still be running"))
		}
	}
	// A request and its job's run are stored one after the other, so the service may have
	// stopped in between. Then neither goes on.
	waiting := s.jobs.openRuns()
	for _, id := range slices.Collect(maps.Keys(s.records)) {
		if r := s.records[id]; r.Phase != phaseOpen || r.Job == nil {
			continue
		}
		if !slices.Contains(waiting, id) {
			s.end(id, phaseNotRun, because("the job's run is gone"))
		}
		waiting = slices.DeleteFunc(waiting, func(w string) bool { return w == id })
	}
	for _, id := range waiting {
		why := "the service stopped before the job started"
		s.jobs.close(id, runNotRun, &why, nil)
	}
}

func because(why string) func(*record) { return func(r *record) { r.Reason = &why } }

// recoverRemote: remote approval may have been turned on or off since.
func (s *Service) recoverRemote(r *record) {
	var err error
	switch {
	case s.config.Remote != nil && r.Remote == nil && r.Phase == phaseOpen:
		var frame *wire.SudoRequest
		var b []byte
		if frame, err = s.requestFrame(r); err == nil {
			if b, r.Remote, err = s.remotePart(frame); err == nil {
				err = s.store.saveRemote(r.ID, b)
			}
		}
	case s.config.Remote == nil && r.Remote != nil:
		// Flow won't tell the agent any more.
		told := r.Remote.Closed || r.Phase == phaseCancelled
		if r.ended() && !told && !r.wokenFromHere() {
			r.FinishedUnacked = r.NotifyAgentID != nil
		}
		r.Remote = nil
	default:
		return
	}
	if err == nil {
		err = s.store.save(r)
	}
	if err != nil {
		log.Printf("can't store request %s: %v", r.ID, err)
	}
}

func (s *Service) isOpen(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	r := s.records[id]
	return r != nil && r.Phase == phaseOpen
}

// Who may do what.

// admin is the account, if it is in the admin group at this moment.
func (s *Service) admin(uid uint32) *Account {
	a, err := s.accounts.ByUID(uid)
	if err == nil && a != nil {
		var groups []string
		if groups, err = s.accounts.Groups(*a); err == nil && slices.Contains(groups, s.config.AdminGroup) {
			return a
		}
	}
	if err != nil {
		log.Printf("treating user %d as no admin: %v", uid, err)
	}
	return nil
}

func (s *Service) notAdmin() *Refusal {
	return refuse("not_admin", "you are not in the group "+s.config.AdminGroup)
}

// mayAsk is the account, if it may ask for commands at this moment.
func (s *Service) mayAsk(uid uint32) (*Account, *Refusal) {
	failed := func(why any) (*Account, *Refusal) {
		return nil, refuse("not_allowed", fmt.Sprintf("your account can't be checked: %v", why))
	}
	a, err := s.accounts.ByUID(uid)
	if err != nil {
		return failed(err)
	}
	if a == nil {
		return failed("it doesn't exist")
	}
	groups, err := s.accounts.Groups(*a)
	if err != nil {
		return failed(err)
	}
	if uid == 0 || slices.Contains(groups, s.config.AdminGroup) {
		return nil, refuse("requester_is_admin", a.Name+" is an admin of this machine: use sudo")
	}
	if i := s.config.rootGroup(groups); i >= 0 {
		return nil, refuse("not_allowed", fmt.Sprintf("%s is in the group %s, which amounts to root", a.Name, groups[i]))
	}
	if !slices.Contains(s.config.AgentAccounts, a.Name) {
		return nil, refuse("not_allowed", a.Name+" is not in agent_accounts")
	}
	return a, nil
}

// own is the account's own request. Another account's looks like none at all.
func (s *Service) own(uid uint32, id string) (*record, *Refusal) {
	if r := s.records[id]; r != nil && r.UID == uid {
		if a, err := s.accounts.ByUID(uid); err == nil && a != nil && a.Name == r.Requester {
			return r, nil
		}
	}
	return nil, refuse("not_found", "you have no such request")
}

// The wrapper's side.

// submit stores a request. It returns its ID and whether it was open already.
func (s *Service) submit(uid uint32, submit Submit) (id string, existing bool, no *Refusal) {
	id, existing, no = s.trySubmit(uid, submit)
	if no != nil {
		audit("refused", nil, map[string]any{"uid": uid, "code": no.Code, "why": no.Message})
	}
	return id, existing, no
}

func (s *Service) trySubmit(uid uint32, submit Submit) (string, bool, *Refusal) {
	account, no := s.mayAsk(uid)
	if no != nil {
		return "", false, no
	}
	c := s.config
	ownPaths := []string{c.StateDir, c.JobsDir, c.PlansDir}
	if c.LoadedFrom != "" {
		ownPaths = append(ownPaths, c.LoadedFrom) // It says where the others are.
	}
	p, err := prepare(submit, s.trusted, ownPaths)
	if err != nil {
		return "", false, refuse("invalid", err.Error())
	}
	if p.preparationAccount != "" {
		if _, err := preparationAccount(c, s.accounts, p.preparationAccount); err != nil {
			return "", false, refuse("invalid", "the job file can't be installed: "+err.Error())
		}
	}
	internal := func(err error) (string, bool, *Refusal) {
		return "", false, refuse("internal", "the request can't be stored: "+err.Error())
	}
	var scriptSHA256 *string
	if submit.Script != nil {
		sum := sha([]byte(*submit.Script))
		scriptSHA256 = &sum
	}
	b, err := encode([]any{p.target, p.interpreterArg, nonNil(p.args), scriptSHA256, submit.NotifyAgentID})
	if err != nil {
		return internal(err)
	}
	fingerprint := sha(b)

	s.mu.Lock()
	defer s.mu.Unlock()
	s.expire()
	for _, r := range s.records {
		if r.Phase == phaseOpen && r.UID == uid && r.Requester == account.Name && r.Fingerprint == fingerprint {
			return r.ID, true, nil
		}
	}
	if no := s.checkLimits(uid); no != nil {
		return "", false, no
	}
	id := randomID()
	argv := []string{p.target.RunPath}
	if p.interpreterArg != nil {
		argv = append(argv, *p.interpreterArg)
	}
	if submit.Script != nil {
		argv = append(argv, s.store.scriptPath(id))
	}
	argv = append(argv, p.args...)
	limit, now := c.InlineApproveMaxLength, time.Now().UTC()
	r := &record{ID: id, UID: uid, Requester: account.Name, Target: p.target, Argv: argv, ScriptSHA256: scriptSHA256,
		NotifyAgentID: submit.NotifyAgentID, Warnings: nonNil(p.warnings),
		InlineApprove: p.plain && len(oneLine(argv)) <= limit && len(p.target.Executable) <= limit && len(p.target.Cwd) <= limit,
		Fingerprint:   fingerprint, CreatedAt: now, ExpiresAt: s.expiresAt(now), Phase: phaseOpen}
	if err := s.announce(r, submit.Script, nil); err != nil {
		return internal(err)
	}
	return id, false, nil
}

func (s *Service) expiresAt(created time.Time) *time.Time {
	if s.config.ExpiresAfterSeconds == 0 {
		return nil
	}
	t := created.Add(time.Duration(s.config.ExpiresAfterSeconds) * time.Second)
	return &t
}

// announce stores a new request and shows it to the admins, unless it has ended.
func (s *Service) announce(r *record, script, details *string) error {
	frame := requestFrame(s.host, r, script, details)
	b, remote, err := s.remotePart(frame)
	if err != nil {
		return err
	}
	r.Remote = remote
	open := r.Phase == phaseOpen
	r.FinishedUnacked = !open && r.wokenFromHere()
	if err := s.store.create(r, script, details, b); err != nil {
		return err
	}
	if open {
		audit("requested", r, map[string]any{"warnings": r.Warnings})
		if line := frameLine(frame); line != nil && s.config.LocalApproval {
			s.tellAdmins(line)
		}
	}
	s.records[r.ID] = r
	s.remoteChanged()
	s.changed.tell()
	s.prune(r.UID)
	if !open {
		s.sendFinished()
	}
	return nil
}

// startJob starts a job. One that asks every time is prepared first, and then waits as a
// request with the ID that this returns.
func (s *Service) startJob(uid uint32, name string, inputs map[string]string, notify *string) (id string, asks bool, no *Refusal) {
	s.mu.Lock()
	s.expire()
	mayAsk := s.checkLimits(uid)
	s.mu.Unlock()
	id, asks, no = s.jobs.start(uid, name, inputs, notify, mayAsk)
	if asks {
		go func() {
			if found := s.jobs.prepare(id); found != nil {
				s.askForJob(id, *found)
			}
			s.mu.Lock()
			defer s.mu.Unlock()
			s.tellUnprepared()
		}()
	}
	return id, asks, no
}

func (s *Service) askForJob(id string, found ready) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.jobs.open(id) {
		return
	}
	r := requestOfJob(id, found)
	sum := sha([]byte(found.details))
	r.DetailsSHA256, r.ExpiresAt = &sum, s.expiresAt(r.CreatedAt)
	if err := s.announce(r, nil, &found.details); err != nil {
		why := "the request can't be stored: " + err.Error()
		s.jobs.close(id, runNotRun, &why, nil)
		return
	}
	s.jobs.told(id)
}

// tellUnprepared has the agents woken whose jobs ended before anyone was asked. Each gets a
// request that has ended already, which goes the way of all others. One that can't be stored
// is tried again on the next tick.
func (s *Service) tellUnprepared() {
	for _, run := range s.jobs.untold() {
		// The service may have stopped right after it stored the request. And what the agent
		// withdrew itself, it knows.
		if s.records[run.id] == nil && run.result != runCancelled {
			r := requestOfJob(run.id, run.ready)
			r.Phase, r.EndedAt, r.Reason = phaseNotRun, &r.CreatedAt, run.reason
			if err := s.announce(r, nil, nil); err != nil {
				if !s.untold[run.id] {
					s.untold[run.id] = true
					log.Printf("the agent of job run %s isn't woken yet: %v", run.id, err)
				}
				continue
			}
		}
		delete(s.untold, run.id)
		s.jobs.told(run.id)
	}
}

// checkLimits fails when the account may not make another request now.
func (s *Service) checkLimits(uid uint32) *Refusal {
	open, since, recent := 0, s.windowStart(), []time.Time{}
	for _, r := range s.records {
		if r.UID != uid {
			continue
		}
		if r.Phase == phaseOpen {
			open++
		}
		if r.CreatedAt.After(since) {
			recent = append(recent, r.CreatedAt)
		}
	}
	if open >= s.config.MaxOpenRequests {
		return refuse("too_many_open", fmt.Sprintf("%d of your requests still wait for an answer; cancel one or wait", open))
	}
	// Each one is a popup for the admins, also if it is withdrawn right away.
	most := s.config.MaxRequestsPerWindow
	if len(recent) < most {
		return nil
	}
	slices.SortFunc(recent, time.Time.Compare)
	// Once this one is out of the window, there is room again.
	left := int64(recent[max(0, len(recent)-max(1, most))].Sub(since)/time.Second) + 1
	return refuse("too_many_requests", fmt.Sprintf(
		"you made %d requests in the last %d seconds, and %d are allowed, withdrawn and denied ones included; try again in %d seconds",
		len(recent), s.config.RequestWindowSeconds, most, left))
}

func (s *Service) windowStart() time.Time {
	return time.Now().UTC().Add(-time.Duration(s.config.RequestWindowSeconds) * time.Second)
}

// wait is the status once the request has ended, or as it is after limit.
func (s *Service) wait(uid uint32, id string, limit time.Duration) (Status, *Refusal) {
	deadline := time.Now().Add(limit)
	s.mu.Lock()
	defer s.mu.Unlock()
	for {
		s.expire()
		r, no := s.own(uid, id)
		if no != nil {
			return Status{}, no
		}
		now, left := statusOf(r), time.Until(deadline)
		if now.ended() || left <= 0 {
			return now, nil
		}
		s.changed.wait(&s.mu, left)
	}
}

// output is a part of what the command has printed. Empty at the end.
func (s *Service) output(uid uint32, id, stream string, offset uint64) ([]byte, *Refusal) {
	s.mu.Lock()
	_, no := s.own(uid, id)
	s.mu.Unlock()
	if no != nil {
		return nil, no
	}
	return readOutput(s.store.outputPath(id, stream), offset)
}

// cancel withdraws a request that nobody has answered yet.
func (s *Service) cancel(uid uint32, id string) (Status, *Refusal) {
	if stopping, found, no := s.jobs.cancel(uid, id); found {
		return stopping, no
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.expire()
	r, no := s.own(uid, id)
	if no != nil {
		return Status{}, no
	}
	if r.Phase != phaseOpen {
		return Status{}, refuse("not_open", notOpen(r))
	}
	next, now := r.clone(), time.Now().UTC()
	next.Phase, next.EndedAt = phaseCancelled, &now
	if no := s.commit(next); no != nil {
		return Status{}, no
	}
	audit("cancelled", next, map[string]any{})
	s.closeJob(id)
	s.tellResolved(id, "cancelled")
	return statusOf(next), nil
}

// WorkFort's side.

// connect connects an admin, who gets the open requests first. false for anybody else: they
// are told nothing.
func (s *Service) connect(uid uint32) (uint64, <-chan []byte, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	// Looked up under the lock, so that nothing is announced in between.
	admin := s.admin(uid)
	if admin == nil {
		return 0, nil, false
	}
	s.expire()
	var first [][]byte
	if line := s.deviceKeyLine(admin); line != nil {
		first = append(first, line)
	}
	if s.config.LocalApproval {
		var open []*record
		for _, r := range s.records {
			if r.Phase == phaseOpen {
				open = append(open, r)
			}
		}
		slices.SortFunc(open, func(a, b *record) int { return earlier(a.CreatedAt, b.CreatedAt, a.ID, b.ID) })
		for _, r := range open {
			frame, err := s.requestFrame(r)
			if err != nil {
				log.Printf("not showing request %s: %v", r.ID, err)
				continue
			}
			if line := frameLine(frame); line != nil {
				first = append(first, line)
			}
		}
	}
	if len(first) > clientQueue {
		return 0, nil, false
	}
	lines := make(chan []byte, clientQueue)
	for _, line := range first {
		lines <- line
	}
	s.nextSession++
	id := s.nextSession
	s.sessions[id] = &session{uid: uid, lines: lines}
	s.sendFinished()
	return id, lines, true
}

func (s *Service) disconnect(id uint64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.drop(id)
	s.sendFinished()
}

// drop ends a session. Its writer sends what is queued, then closes the connection.
func (s *Service) drop(id uint64) {
	if one := s.sessions[id]; one != nil {
		close(one.lines)
		delete(s.sessions, id)
	}
}

// queue queues a line without waiting. false: the client doesn't read.
func (one *session) queue(line []byte) bool {
	select {
	case one.lines <- line:
		return true
	default:
		return false
	}
}

// send answers one client.
func (s *Service) send(id uint64, line []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if one := s.sessions[id]; one != nil && line != nil {
		// A client that doesn't read is dropped at the next announcement.
		one.queue(line)
	}
}

// answer takes an admin's answer at this machine. Only exactly "approve" approves.
func (s *Service) answer(uid uint32, id, decision string) *Refusal {
	no := s.tryAnswer(uid, id, decision)
	if no != nil {
		audit("answer_refused", nil, map[string]any{"uid": uid, "id": id, "decision": decision, "code": no.Code})
	}
	return no
}

func (s *Service) tryAnswer(uid uint32, id, decision string) *Refusal {
	if !isDecision(decision) {
		return refuse("invalid_decision", "the decision must be approve or deny")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	// Looked up now, not when the client connected.
	admin := s.admin(uid)
	if admin == nil {
		return s.notAdmin()
	}
	if !s.config.LocalApproval {
		return refuse("local_approval_off", "this machine takes only answers signed by an approver's device")
	}
	s.expire()
	return s.decide(id, admin, decision == "approve", nil)
}

// decide acts on an answer that counts, by admin here or with a signature by the device
// keyID. Call it under the lock that the answer was checked under, so that the first one
// wins.
func (s *Service) decide(id string, admin *Account, approve bool, keyID *string) *Refusal {
	r := s.records[id]
	if r == nil {
		return refuse("not_found", "there is no such request")
	}
	if r.Phase != phaseOpen {
		return refuse("not_open", notOpen(r))
	}
	next := r.clone()
	now := time.Now().UTC()
	next.AnsweredBy, next.AnsweredUID, next.AnsweredAt = &admin.Name, &admin.UID, &now
	if next.Remote != nil {
		next.Remote.AnsweredWith = keyID
	}
	detail := map[string]any{"by": admin.Name, "device": keyID}
	if !approve {
		next.Phase, next.EndedAt, next.FinishedUnacked = phaseDenied, &now, next.wokenFromHere()
		if no := s.commit(next); no != nil {
			return no
		}
		audit("denied", next, detail)
		s.closeJob(id)
		s.tellResolved(id, "denied")
		s.sendFinished()
		return nil
	}
	// Used from here on, on disk too, whatever happens next.
	next.Phase = phaseApproved
	if no := s.commit(next); no != nil {
		return no
	}
	audit("approved", next, detail)
	// First, so that WorkFort can go on showing it.
	s.tellRun(next)
	s.tellResolved(id, "approved")
	go s.run(id)
	return nil
}

// acknowledge: WorkFort passed the end of a request on to its agent.
func (s *Service) acknowledge(uid uint32, id string) *Refusal {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.admin(uid) == nil {
		return refuse("not_admin", "only an admin can confirm this")
	}
	r := s.records[id]
	switch {
	case r == nil:
		return refuse("not_found", "there is no such request")
	case !r.ended():
		return refuse("not_finished", "the request has not finished yet")
	case r.FinishedUnacked:
		next := r.clone()
		next.FinishedUnacked = false
		if no := s.commit(next); no != nil {
			return no
		}
		delete(s.sent, id)
	}
	return nil
}

// Running.

func (s *Service) get(id string) *record {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.records[id]
}

// run checks an approved request again and runs it.
func (s *Service) run(id string) {
	r := s.get(id)
	if r == nil {
		return
	}
	if r.Job != nil {
		s.runJob(r)
		return
	}
	c, err := s.recheck(r)
	if err != nil {
		s.notRun(id, err.Error())
		return
	}
	if no := s.markStarted(id); no != nil {
		c.close()
		s.notRun(id, no.Message)
		return
	}
	started, err := c.start()
	if err != nil {
		s.notRun(id, fmt.Sprintf("%s can't be started: %v", s.config.SudoPath, err))
		return
	}
	audit("started", r, map[string]any{"pid": started.pid})
	code, err := started.wait()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.end(id, phaseCompleted, func(r *record) {
		if err != nil {
			because("how the command ended is unknown: " + err.Error())(r)
			return
		}
		r.ExitCode = &code
	})
}

// markStarted notes that the command may start now. It comes first: a request that is noted
// as started never runs again.
func (s *Service) markStarted(id string) *Refusal {
	s.mu.Lock()
	defer s.mu.Unlock()
	r := s.records[id]
	if r == nil || r.Phase != phaseApproved {
		return refuse("not_open", "the request was not waiting for its command")
	}
	next, now := r.clone(), time.Now().UTC()
	next.Phase, next.StartedAt = phaseStarted, &now
	if no := s.commit(next); no != nil {
		return no
	}
	s.tellRun(next)
	return nil
}

// runJob is run for the run of a job, which the jobs check and run.
func (s *Service) runJob(r *record) {
	id := r.ID
	run, target, err := s.jobs.begin(id, r.AnsweredBy)
	if err != nil {
		s.notRun(id, err.Error())
		return
	}
	if no := s.markStarted(id); no != nil {
		s.jobs.end(id, runNotRun, nil, no.Message)
		s.notRun(id, no.Message)
		return
	}
	s.jobs.run(run, target)
	end, no := s.jobs.wait(r.UID, id, 0)
	phase := phaseCompleted
	if no == nil && end.State == runNotRun {
		phase = phaseNotRun
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.end(id, phase, func(r *record) {
		if no != nil {
			r.Reason = &no.Message
			return
		}
		r.ExitCode, r.Reason, r.TimedOut = end.ExitCode, end.Reason, end.State == runTimedOut
	})
}

// closeJob ends the run of a job whose request has ended without it.
func (s *Service) closeJob(id string) {
	r := s.records[id]
	if r == nil || r.Job == nil {
		return
	}
	result, ok := map[string]string{phaseDenied: runDenied, phaseExpired: runExpired,
		phaseCancelled: runCancelled, phaseNotRun: runNotRun}[r.Phase]
	if ok {
		s.jobs.close(id, result, r.Reason, r.AnsweredBy)
	}
}

// recheck returns the command, if the account, the program, the folder and the script are
// still what the admin approved.
func (s *Service) recheck(r *record) (*command, error) {
	account, no := s.mayAsk(r.UID)
	if no != nil {
		return nil, errors.New(no.Message)
	}
	if account.Name != r.Requester {
		return nil, errors.New("your account changed after the request was made")
	}
	if err := r.Target.checkUnchanged(s.trusted); err != nil {
		return nil, err
	}
	if _, err := s.store.script(r); err != nil {
		return nil, err
	}
	return launch{sudo: s.config.SudoPath, user: "root", target: r.Target, args: r.Argv[1:],
		output: func(stream string) string { return s.store.outputPath(r.ID, stream) }}.command()
}

func (s *Service) notRun(id, why string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.end(id, phaseNotRun, because(why))
}

// Changes. All of these are called with the lock held.

// commit stores a change first and applies it only then.
func (s *Service) commit(r *record) *Refusal {
	if err := s.store.save(r); err != nil {
		log.Printf("can't store request %s: %v", r.ID, err)
		return refuse("internal", "the change can't be stored: "+err.Error())
	}
	s.records[r.ID] = r
	s.remoteChanged()
	s.changed.tell()
	return nil
}

// end ends a request. This happened, so it counts even if it can't be stored; after a restart
// the stored phase still keeps the command from running.
func (s *Service) end(id, phase string, change func(*record)) {
	r := s.records[id]
	if r == nil {
		return
	}
	now := time.Now().UTC()
	r = r.clone()
	change(r)
	r.Phase, r.EndedAt = phase, &now
	r.FinishedUnacked = r.wokenFromHere()
	s.records[id] = r
	if err := s.store.save(r); err != nil {
		log.Printf("can't store request %s: %v", id, err)
	}
	audit("ended", r, map[string]any{"result": phase, "exit_code": r.ExitCode, "reason": r.Reason})
	s.remoteChanged()
	s.closeJob(id)
	s.changed.tell()
	s.tellRun(r)
	if phase == phaseExpired {
		s.tellResolved(id, "expired")
	}
	s.sendFinished()
}

func (s *Service) expire() {
	now := time.Now()
	for id, r := range maps.Clone(s.records) {
		if r.Phase == phaseOpen && r.ExpiresAt != nil && !r.ExpiresAt.After(now) {
			s.end(id, phaseExpired, func(*record) {})
		}
	}
}

// tick does the work that is due with time. Call it about once a second, without the lock.
func (s *Service) tick() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.expire()
	s.tellUnprepared()
	s.sendFinished()
}

// prune forgets the account's oldest ended requests. Approved ones are counted apart, so that
// withdrawn requests can't push out the record of what ran. Those that checkLimits still
// counts stay.
func (s *Service) prune(uid uint32) {
	since := s.windowStart()
	for _, approved := range []bool{true, false} {
		var ended []*record
		for _, r := range s.records {
			if r.UID == uid && r.ended() && !r.FinishedUnacked && (r.Remote == nil || r.Remote.Closed) && r.wasApproved() == approved {
				ended = append(ended, r)
			}
		}
		at := func(r *record) time.Time {
			if r.EndedAt == nil {
				return time.Time{}
			}
			return *r.EndedAt
		}
		slices.SortFunc(ended, func(a, b *record) int {
			if c := at(a).Compare(at(b)); c != 0 {
				return c
			}
			return earlier(a.CreatedAt, b.CreatedAt, a.ID, b.ID)
		})
		for _, r := range ended[:max(0, len(ended)-keptPerAccount)] {
			if r.CreatedAt.After(since) {
				continue
			}
			if err := s.store.remove(r.ID); err != nil {
				log.Printf("can't remove request %s: %v", r.ID, err)
				continue
			}
			delete(s.records, r.ID)
		}
	}
}

// Messages to WorkFort.

// requestFrame is the request with the service's own copies of the script and the preview.
func (s *Service) requestFrame(r *record) (*wire.SudoRequest, error) {
	script, err := s.store.script(r)
	if err != nil {
		return nil, err
	}
	details, err := s.store.details(r)
	if err != nil {
		return nil, err
	}
	return requestFrame(s.host, r, script, details), nil
}

func (s *Service) tellResolved(id, outcome string) {
	frame := &wire.SudoResolved{Type: "resolved", Id: id, Outcome: outcome}
	if r := s.records[id]; r != nil && r.AnsweredBy != nil {
		frame.ResolvedBy = *r.AnsweredBy
	}
	if line := frameLine(frame); line != nil {
		s.tellAdmins(line)
	}
}

// tellAdmins sends a line to everyone connected who is still an admin, and drops those who
// aren't or who don't read.
func (s *Service) tellAdmins(line []byte) {
	for id, one := range s.sessions {
		if s.admin(one.uid) == nil || !one.queue(line) {
			s.drop(id)
		}
	}
}

// sendFinished sends each unconfirmed finished that is due to one admin: the one who
// answered, if connected. After three tries without an answer the others get their turn.
func (s *Service) sendFinished() {
	for id, r := range s.records {
		if !r.FinishedUnacked {
			continue
		}
		last, before := s.sent[id]
		if before && s.sessions[last.session] != nil && time.Since(last.at) < s.repeatFinished {
			continue
		}
		for id, one := range s.sessions {
			if s.admin(one.uid) == nil {
				s.drop(id)
			}
		}
		var first, others []uint64
		for _, id := range slices.Sorted(maps.Keys(s.sessions)) {
			if r.AnsweredUID != nil && s.sessions[id].uid == *r.AnsweredUID {
				first = append(first, id)
			} else {
				others = append(others, id)
			}
		}
		to := append(first, others...)
		if len(to) == 0 {
			return
		}
		line := finishedLine(r)
		if line == nil {
			continue
		}
		chosen := to[max(0, last.times-2)%len(to)]
		if !s.sessions[chosen].queue(line) {
			s.drop(chosen)
		}
		s.sent[id] = sent{time.Now(), chosen, last.times + 1}
	}
}

// requestOfJob is the request of a job's run, which has the same ID.
func requestOfJob(id string, found ready) *record {
	return &record{ID: id, UID: found.uid, Requester: found.account, Target: found.target, Argv: found.argv,
		NotifyAgentID: found.notifyAgentID, Warnings: nonNil(found.warnings),
		// Always Review: the command alone doesn't say what it will do.
		InlineApprove: false,
		Job:           &jobRequest{found.job, found.inputs},
		// The job itself is busy, so there is no identical one.
		Fingerprint: id, CreatedAt: time.Now().UTC(), Phase: phaseOpen}
}

func requestFrame(host string, r *record, script, details *string) *wire.SudoRequest {
	f := &wire.SudoRequest{Type: "request", Id: r.ID, Host: host, Requester: r.Requester, Cwd: r.Target.Cwd,
		Executable: r.Target.Executable, Argv: r.Argv, Script: script, Warnings: r.Warnings,
		InlineApprove: r.InlineApprove, CreatedAt: wire.At(r.CreatedAt), NotifyAgentId: r.NotifyAgentID, Details: details}
	if r.ExpiresAt != nil {
		f.ExpiresAt = wire.At(*r.ExpiresAt)
	}
	return f
}

func finishedLine(r *record) []byte {
	if r.NotifyAgentID == nil || !slices.Contains([]string{phaseCompleted, phaseDenied, phaseExpired, phaseNotRun}, r.Phase) {
		return nil
	}
	return frameLine(&wire.SudoFinished{Type: "finished", Id: r.ID, NotifyAgentId: *r.NotifyAgentID, Result: r.Phase, ExitCode: r.ExitCode})
}

func errorLine(id string, no *Refusal) []byte {
	return frameLine(&wire.SudoError{Type: "error", Id: id, Code: no.Code, Message: no.Message})
}

func notOpen(r *record) string {
	what := "approved"
	switch {
	case r.Phase == phaseDenied:
		what = "denied"
	case r.Phase == phaseExpired:
		what = "expired"
	case r.Phase == phaseCancelled:
		what = "withdrawn"
	case r.Phase == phaseNotRun && r.AnsweredBy == nil:
		what = "closed without an answer that counts"
	}
	if r.AnsweredBy != nil {
		what += " by " + *r.AnsweredBy
	}
	return "the request was already " + what
}

func statusOf(r *record) Status {
	state := r.Phase
	if state == phaseApproved || state == phaseStarted {
		state = stageRunning
	}
	return Status{r.ID, state, r.ExitCode, r.Reason, r.AnsweredBy}
}
