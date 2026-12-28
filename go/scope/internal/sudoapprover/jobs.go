// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"fmt"
	"log"
	"maps"
	"os"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// Starts approved jobs, one run of each at a time, and remembers the runs.
//
// <state_dir>/job-state/<name>.json says whether a job is on, and <state_dir>/job-runs/<id>/
// holds run.json, what the run printed (stdout and stderr) and which process it was
// (process).
//
// A run of a job that asks every time begins with its preparation, and then waits as a
// request of the same ID, which the service keeps. It counts as in progress all that time, so
// nothing else changes what it was prepared for. Until it ends, its folder has the saved plan
// (plan).

// keptPerJob is how many ended runs are kept for each job, with their output.
const keptPerJob = 100

const unknownEnd = "the service stopped while the job ran: how it ended is unknown"

// jobRecord is a run. As with record, those in memory are replaced and never changed.
type jobRecord struct {
	JobRun
	UID uint32 `json:"uid"`
	// Argv is the program and all arguments.
	Argv           []string `json:"argv"`
	JobSHA256      string   `json:"job_sha256"` // Of the job file.
	TimeoutSeconds uint64   `json:"timeout_seconds"`
	BootID         string   `json:"boot_id"`
	// BeganAt is when the job itself started, if that wasn't at once.
	BeganAt *time.Time `json:"began_at"`
	Asked   *asked     `json:"asked"` // Only for a job that asks every time.
}

// asked is what an admin approves, to compare it before the job runs.
type asked struct {
	Target Target `json:"target"`
	// Pins are the SHA-256 of the files that the job names.
	Pins map[string]string `json:"pins"`
	// Folders has the hash of each folder that the job names, from before the preparation.
	Folders    map[string]string `json:"folders"`
	PlanSHA256 *string           `json:"plan_sha256"`
	AnsweredBy *string           `json:"answered_by"`
	// NotifyAgentID is the agent to wake at the end. nil once the request that the service
	// keeps has it.
	NotifyAgentID *string `json:"notify_agent_id"`
	cancel        bool    // The preparation is to stop.
}

func (r *jobRecord) clone() *jobRecord {
	c := *r
	if r.Asked != nil {
		a := *r.Asked
		c.Asked = &a
	}
	return &c
}

// ready is a run that an admin can be asked about.
type ready struct {
	uid     uint32
	account string
	job     string
	inputs  map[string]string
	target  Target
	argv    []string
	// details is what the job is, and what the preparation printed.
	details       string
	warnings      []string
	notifyAgentID *string
}

// untold is a run that ended before it became a request, though an agent waits for it.
type untold struct {
	id, result string
	reason     *string
	// ready is what the request would have been. There is no preview.
	ready ready
}

// unprepared is why nobody is asked.
type unprepared struct {
	result, why string
	// For the account that started the job.
	stdout, stderr []byte
}

func notPrepared(err error) *unprepared { return &unprepared{result: runNotRun, why: err.Error()} }

type storedState struct {
	JobState
	// Version is the installed file that Nonce was made for.
	Version string `json:"version"`
}

// signal wakes those who wait for a change under a mutex.
type signal struct{ told chan struct{} }

// tell wakes all. Call it with the mutex held.
func (s *signal) tell() {
	if s.told != nil {
		close(s.told)
		s.told = nil
	}
}

// wait gives mu up until tell or for limit at most.
func (s *signal) wait(mu *sync.Mutex, limit time.Duration) {
	if s.told == nil {
		s.told = make(chan struct{})
	}
	told, timer := s.told, time.NewTimer(limit)
	defer timer.Stop()
	mu.Unlock()
	select {
	case <-told:
	case <-timer.C:
	}
	mu.Lock()
}

type jobs struct {
	config       *Config
	grace        time.Duration
	accounts     Accounts
	trusted      uint32
	states, runs string
	// mu is also held while a job's state on disk is read or changed. It is taken after the
	// service's, never before.
	mu      sync.Mutex
	records map[string]*jobRecord
	changed signal
	// listener is told after a run started or ended and after a job was switched. The service
	// may hold its lock then, so it must not take it.
	listener func()
}

// newJobs reads the earlier runs. One that is still going on keeps its job busy.
func newJobs(c *Config, accounts Accounts, trusted uint32, listener func()) (*jobs, error) {
	j := &jobs{config: c, grace: time.Duration(c.JobStopSeconds) * time.Second, accounts: accounts,
		trusted: trusted, records: map[string]*jobRecord{}, listener: listener}
	var err error
	if j.states, err = privateFolder(join(c.StateDir, "job-state"), trusted); err != nil {
		return nil, err
	}
	if j.runs, err = privateFolder(join(c.StateDir, "job-runs"), trusted); err != nil {
		return nil, err
	}
	j.removeOldPlanFolders()
	boot, err := bootID()
	if err != nil {
		return nil, fmt.Errorf("the boot ID: %w", cause(err))
	}
	entries, err := os.ReadDir(j.runs)
	if err != nil {
		return nil, at(j.runs, err)
	}
	for _, e := range entries {
		r, err := j.read(e.Name())
		if err != nil {
			log.Printf("skipping job run %q: %v", e.Name(), err)
			continue
		}
		j.recover(r, boot)
	}
	return j, nil
}

func (j *jobs) read(id string) (*jobRecord, error) {
	r := &jobRecord{}
	err := readStored(join(j.dir(id), "run.json"), r, "id", "job", "account", "inputs", "started_at", "uid", "argv",
		"job_sha256", "timeout_seconds", "boot_id")
	if err != nil {
		return nil, err
	}
	if r.ID != id {
		return nil, fmt.Errorf("it has another run's ID")
	}
	switch r.Stage {
	case "":
		r.Stage = stageRunning // From before there were stages.
	case stagePreparing, stageOpen, stageRunning:
	default:
		return nil, fmt.Errorf("unknown stage %q", r.Stage)
	}
	known := []string{runCompleted, runTimedOut, runNotRun, runUnknown, runDenied, runExpired, runCancelled}
	if r.Result != nil && !slices.Contains(known, *r.Result) {
		return nil, fmt.Errorf("unknown result %q", *r.Result)
	}
	if len(r.Argv) == 0 {
		return nil, fmt.Errorf("it has no command")
	}
	return r, nil
}

// removeOldPlanFolders removes what preparations of an earlier service left.
func (j *jobs) removeOldPlanFolders() {
	entries, _ := os.ReadDir(j.config.PlansDir)
	for _, e := range entries {
		if len(e.Name()) == 32 && strings.Trim(e.Name(), "0123456789abcdefABCDEF") == "" {
			(&planFolder{path: join(j.config.PlansDir, e.Name())}).remove()
		}
	}
}

// recover takes over a run of an earlier service. It is never started again.
func (j *jobs) recover(r *jobRecord, boot string) {
	id := r.ID
	j.mu.Lock()
	j.records[id] = r
	j.mu.Unlock()
	if r.Result != nil {
		j.removePlan(id)
		return
	}
	sameBoot := r.BootID == boot
	switch r.Stage {
	case stageOpen:
		return // The service knows whether the request is still open.
	case stagePreparing:
		left, ok := storedProcess(j.preparingPath(id))
		go func() {
			if ok && sameBoot && left.isRunning() {
				left.stop(j.grace)
			}
			j.end(id, runNotRun, nil, "the service stopped before the job was prepared")
		}()
		return
	}
	// The process writes this itself before the program starts, so without it nothing ran,
	// unless the machine stopped before it was on disk.
	p, ok := storedProcess(j.processPath(id))
	switch {
	case ok && sameBoot && p.isRunning():
		began := r.StartedAt
		if r.BeganAt != nil {
			began = *r.BeganAt
		}
		left := time.Until(began.Add(time.Duration(r.TimeoutSeconds) * time.Second))
		go j.watch(id, p, nil, time.Now().Add(max(left, 0)))
	case !ok && sameBoot:
		j.end(id, runNotRun, nil, "the service stopped before the job started")
	default:
		j.end(id, runUnknown, nil, unknownEnd)
	}
}

func storedProcess(path string) (process, bool) {
	stat, err := os.ReadFile(path)
	if err != nil {
		return process{}, false
	}
	e, ok := parseStat(string(stat))
	return e.process, ok
}

func (j *jobs) dir(id string) string         { return join(j.runs, id) }
func (j *jobs) processPath(id string) string { return join(j.dir(id), "process") }

// preparingPath is of the process of the preparation.
func (j *jobs) preparingPath(id string) string      { return join(j.dir(id), "prepare-process") }
func (j *jobs) planPath(id string) string           { return join(j.dir(id), "plan") }
func (j *jobs) outputPath(id, stream string) string { return join(j.dir(id), stream) }

// removePlan: a plan is used once at most, and may have secrets.
func (j *jobs) removePlan(id string) {
	if err := os.Remove(j.planPath(id)); err != nil && !missing(err) {
		log.Printf("can't remove the plan of job run %s: %v", id, err)
	}
}

func (j *jobs) get(id string) *jobRecord {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.records[id]
}

// Who may do what.

func (j *jobs) account(uid uint32) (*Account, *Refusal) {
	a, err := j.accounts.ByUID(uid)
	if err != nil {
		return nil, refuse("not_allowed", "your account can't be checked: "+err.Error())
	}
	if a == nil {
		return nil, refuse("not_allowed", "your account doesn't exist")
	}
	return a, nil
}

// seesAll: root and admins see every job and run.
func (j *jobs) seesAll(a *Account) bool {
	if a.UID == 0 {
		return true
	}
	groups, err := j.accounts.Groups(*a)
	return err == nil && slices.Contains(groups, j.config.AdminGroup)
}

func (j *jobs) installed(name string) bool {
	return validJobName(name) && exists(jobPath(j.config.JobsDir, name))
}

// Starting.

// start starts a job right away. One that asks every time is only accepted here without a
// refusal in mayAsk, and then has to be prepared (prepare).
func (j *jobs) start(uid uint32, name string, inputs map[string]string, notify *string, mayAsk *Refusal) (id string, asks bool, no *Refusal) {
	id, asks, no = j.tryStart(uid, name, inputs, notify, mayAsk)
	if no != nil {
		// The name comes from the caller and may be anything.
		var job any
		if validJobName(name) {
			job = name
		}
		auditLine(map[string]any{"event": "job_refused", "uid": uid, "job": job, "code": no.Code, "why": no.Message})
	}
	return id, asks, no
}

func (j *jobs) tryStart(uid uint32, name string, inputs map[string]string, notify *string, mayAsk *Refusal) (string, bool, *Refusal) {
	no := func(code, format string, args ...any) (string, bool, *Refusal) {
		return "", false, refuse(code, fmt.Sprintf(format, args...))
	}
	account, refused := j.account(uid)
	if refused != nil {
		return "", false, refused
	}
	if !j.installed(name) {
		return no("not_found", "there is no such job")
	}
	// Held from before the file is read, so that the version that is checked and started is
	// also the one whose state is looked up.
	j.mu.Lock()
	defer j.mu.Unlock()
	job, err := loadJob(j.config.JobsDir, name, j.trusted)
	if err != nil {
		return no("broken_job", "the job file can't be used: %v", err)
	}
	if !slices.Contains(job.Accounts, account.Name) {
		return no("not_allowed", "%s may not start the job %s", account.Name, name)
	}
	if inputs == nil {
		inputs = map[string]string{}
	}
	if err := job.checkInputs(inputs); err != nil {
		return no("invalid_input", "%v", err)
	}
	if notify != nil {
		if err := checkAgentID(*notify); err != nil {
			return no("invalid", "%v", err)
		}
		if !job.AskEveryTime {
			return no("invalid", "the job %s starts without asking, so no agent can be woken at its end: use --wait", name)
		}
	}
	args := fill(job.Args, inputs, "")
	// Only root can change these files, so agents can't between now and the moment the
	// program reads them.
	target, err := job.checkFiles(args, j.trusted)
	if err != nil {
		return no("unsafe_files", "%v", err)
	}
	var a *asked
	if job.AskEveryTime {
		if mayAsk != nil {
			return "", false, mayAsk
		}
		if p := job.Preparation; p != nil {
			if _, err := j.preparationAccount(p, uid); err != nil {
				return no("broken_job", "%v", err)
			}
			if _, err := p.checkFiles(fill(p.Args, inputs, ""), j.trusted); err != nil {
				return no("unsafe_files", "%v", err)
			}
		}
		pins, err := job.pins(args)
		if err != nil {
			return no("unsafe_files", "%v", err)
		}
		a = &asked{Target: target, Pins: pins, Folders: map[string]string{}, NotifyAgentID: notify}
	}

	state, err := j.state(name, job.version)
	if err != nil {
		return no("internal", "%v", err)
	}
	if !state.Enabled {
		return no("job_off", "an admin switched the job %s off", name)
	}
	if busy := j.running(name); busy != nil {
		switch busy.Stage {
		case stagePreparing:
			return no("already_running", "the job %s is being prepared already, as %s", name, busy.ID)
		case stageOpen:
			return no("already_running", "the job %s already waits for an admin, as %s: wait, or withdraw it with --cancel", name, busy.ID)
		}
		return no("already_running", "the job %s is running already, as %s", name, busy.ID)
	}
	id := randomID()
	argv := append([]string{target.RunPath}, fill(job.Args, inputs, j.planPath(id))...)
	// Together with the preview it must fit in one message.
	if a != nil && size(argv) > maxArgv {
		return no("broken_job", "the job's command is longer than %d bytes", maxArgv)
	}
	boot, err := bootID()
	if err != nil {
		return no("internal", "%v", err)
	}
	r := &jobRecord{
		JobRun: JobRun{ID: id, Job: name, Account: account.Name, Inputs: inputs, StartedAt: time.Now().UTC(), Stage: stageRunning},
		UID:    uid, Argv: argv, JobSHA256: job.sha256, TimeoutSeconds: job.TimeoutSeconds, BootID: boot, Asked: a,
	}
	event := "job_started"
	if a != nil {
		r.Stage, event = stagePreparing, "job_requested"
	}
	if err = os.Mkdir(j.dir(id), 0o700); err == nil {
		if err = j.save(r); err == nil {
			err = syncDir(j.runs)
		}
		if err != nil {
			_ = os.RemoveAll(j.dir(id))
		}
	}
	if err != nil {
		return no("internal", "the run can't be stored: %v", err)
	}
	auditLine(map[string]any{"event": event, "id": id, "job": name, "uid": uid, "account": r.Account,
		"inputs": inputs, "argv": argv, "job_sha256": r.JobSHA256})
	j.records[id] = r
	j.prune(name)
	if a != nil {
		return id, true, nil
	}
	j.listener()
	go func() {
		// Here, because it may take a while and nothing else should wait.
		if err := checkFolders(job.Folders, j.trusted); err != nil {
			j.end(id, runNotRun, nil, err.Error())
			return
		}
		j.run(r, target)
	}()
	return id, false, nil
}

// Asking every time.

func (j *jobs) preparationAccount(p *Preparation, starter uint32) (*Account, error) {
	a, err := preparationAccount(j.config, j.accounts, p.Account)
	if err == nil && a.UID == starter {
		return nil, fmt.Errorf("%s starts the job, so it can't prepare it", a.Name)
	}
	return a, err
}

// prepare runs the preparation, if the job has one. nil: the run has ended, and nobody is to
// be asked. Otherwise open or end has to follow.
func (j *jobs) prepare(id string) *ready {
	r := j.get(id)
	if r == nil {
		return nil
	}
	r = r.clone()
	found, failed := j.tryPrepare(r)
	if failed == nil {
		return found
	}
	for stream, data := range map[string][]byte{stdout: failed.stdout, stderr: failed.stderr} {
		if err := writeAtomic(j.outputPath(id, stream), data, 0o600); err != nil {
			log.Printf("can't store the output of job run %s: %v", id, err)
		}
	}
	j.audit("job_preparation_failed", r, failed.why)
	j.end(id, failed.result, nil, failed.why)
	return nil
}

func (j *jobs) audit(event string, r *jobRecord, detail any) {
	auditLine(map[string]any{"event": event, "id": r.ID, "job": r.Job, "uid": r.UID, "account": r.Account,
		"inputs": r.Inputs, "detail": detail})
}

func (j *jobs) tryPrepare(r *jobRecord) (*ready, *unprepared) {
	job, target, err := j.recheck(r)
	if err != nil {
		return nil, notPrepared(err)
	}
	// Before the preparation reads them, so that a change meanwhile shows.
	folders, err := hashFolders(job.Folders, j.trusted)
	if err != nil {
		return nil, notPrepared(err)
	}
	j.note(r, func(a *asked) { a.Folders = folders })
	printed, warnings := "", []string{}
	if job.Preparation != nil {
		text, plan, failed := j.runPreparation(r, job.Preparation, job.savesPlan())
		if failed != nil {
			return nil, failed
		}
		j.note(r, func(a *asked) { a.PlanSHA256 = plan })
		if strings.ContainsFunc(text, func(c rune) bool { return hidden(c) && c != '\n' && c != '\t' }) {
			warnings = append(warnings, "The preview contains control or invisible characters")
		}
		printed = text
		// The job's files may have been replaced meanwhile.
		if _, _, err := j.recheck(r); err != nil {
			return nil, notPrepared(err)
		}
		if err := j.recheckFolders(job, r); err != nil {
			return nil, notPrepared(err)
		}
	}
	for _, name := range job.unseenInputs() {
		warnings = append(warnings, fmt.Sprintf(
			"Only the preparation got this input, so the command doesn't show it: %s=%q", name, r.Inputs[name]))
	}
	j.audit("job_prepared", r, map[string]any{"warnings": warnings, "plan_sha256": r.Asked.PlanSHA256, "folders": r.Asked.Folders})
	found := readyOf(r)
	found.target, found.details, found.warnings = target, about(job.Definition, r)+printed, warnings
	return &found, nil
}

// untold are the runs that ended before they became a request, though an agent waits for
// them. told has to follow for each.
func (j *jobs) untold() (found []untold) {
	j.mu.Lock()
	defer j.mu.Unlock()
	for _, r := range j.records {
		if r.Asked != nil && r.Asked.NotifyAgentID != nil && r.Result != nil {
			found = append(found, untold{r.ID, *r.Result, r.Reason, readyOf(r)})
		}
	}
	return found
}

// told: the request of this run tells the agent from now on, or nobody has to.
func (j *jobs) told(id string) {
	j.mu.Lock()
	defer j.mu.Unlock()
	r := j.records[id]
	if r == nil || r.Asked == nil || r.Asked.NotifyAgentID == nil {
		return
	}
	r = r.clone()
	r.Asked.NotifyAgentID = nil
	j.records[id] = r
	if err := j.save(r); err != nil {
		log.Printf("can't store job run %s: %v", id, err)
	}
}

// note notes something about a run, here and in the caller's copy.
func (j *jobs) note(r *jobRecord, change func(*asked)) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if current := j.records[r.ID]; current != nil && current.Asked != nil {
		next := current.clone()
		change(next.Asked)
		j.records[r.ID] = next
		r.Asked = next.clone().Asked
	}
}

// runPreparation runs the preparation as its account and returns what it printed. Its plan is
// then stored where only root can change it, and its SHA-256 returned.
func (j *jobs) runPreparation(r *jobRecord, p *Preparation, savesPlan bool) (string, *string, *unprepared) {
	no := func(err error) (string, *string, *unprepared) { return "", nil, notPrepared(err) }
	account, err := j.preparationAccount(p, r.UID)
	if err != nil {
		return no(err)
	}
	if _, err := unusedPreparationAccount(j.config, j.accounts, account.Name); err != nil {
		return no(err)
	}
	target, err := p.checkFiles(fill(p.Args, r.Inputs, ""), j.trusted)
	if err != nil {
		return no(err)
	}
	var folder *planFolder
	plan := ""
	if savesPlan {
		if folder, err = newPlanFolder(j.config.PlansDir, r.ID, account.UID, j.trusted); err != nil {
			return no(err)
		}
		defer folder.remove()
		plan = folder.plan()
	}
	args := fill(p.Args, r.Inputs, plan)
	c, err := launch{sudo: j.config.SudoPath, user: account.Name, target: target, args: args, process: j.preparingPath(r.ID)}.command()
	if err != nil {
		return no(err)
	}
	j.audit("job_preparation_started", r, map[string]any{"as": account.Name, "program": target.RunPath, "args": args})
	cancelled := func() bool {
		now := j.get(r.ID)
		return now == nil || now.Asked == nil || now.Asked.cancel
	}
	got, err := capture(c, time.Duration(p.TimeoutSeconds)*time.Second, j.grace, cancelled)
	if err != nil {
		return no(fmt.Errorf("the preparation failed: %w", err))
	}
	failed := &unprepared{result: runNotRun, stderr: got.stderr}
	switch {
	case got.end == endPrintedTooMuch:
		failed.why = "the preparation printed more than 1 MiB: split the change into several smaller ones and request each one"
	case got.end == endTimedOut:
		failed.result, failed.why = runTimedOut, "the preparation ran longer than its timeout_seconds and was stopped"
	case got.end == endCancelled:
		failed.result, failed.why = runCancelled, "withdrawn during the preparation"
	case got.code != 0:
		failed.stdout, failed.why = got.stdout, fmt.Sprintf("the preparation failed with exit code %d", got.code)
	case !utf8.Valid(got.stdout):
		failed.why = "the preparation printed something that is not valid UTF-8 text"
	case strings.TrimSpace(string(got.stdout)) == "":
		failed.why = "the preparation printed nothing, so there is nothing to review"
	case folder == nil:
		return string(got.stdout), nil, nil
	default:
		sum, err := j.keepPlan(r.ID, folder)
		if err != nil {
			return no(err)
		}
		return string(got.stdout), &sum, nil
	}
	return "", nil, failed
}

// keepPlan copies the plan to where the preparation's account can't reach it, and returns its
// SHA-256.
func (j *jobs) keepPlan(id string, f *planFolder) (string, error) {
	data, err := f.read()
	if err != nil {
		return "", fmt.Errorf("the preparation failed: %w", err)
	}
	if err := writeAtomic(j.planPath(id), data, 0o400); err != nil {
		return "", fmt.Errorf("the plan can't be stored: %w", err)
	}
	return sha(data), nil
}

// recheckFolders fails unless the job's folders are as they were before the preparation. This
// reads all of them, so don't hold the lock.
func (j *jobs) recheckFolders(job *loadedJob, r *jobRecord) error {
	now, err := hashFolders(job.Folders, j.trusted)
	if err != nil {
		return err
	}
	for _, folder := range slices.Sorted(maps.Keys(now)) {
		if r.Asked.Folders[folder] != now[folder] {
			return fmt.Errorf("something in %s changed after the request was made", folder)
		}
	}
	return nil
}

// recheck fails unless everything but the folders is still as it was when the run was
// requested. It returns the job, and its program as it is now.
func (j *jobs) recheck(r *jobRecord) (*loadedJob, Target, error) {
	no := func(format string, args ...any) (*loadedJob, Target, error) {
		return nil, Target{}, fmt.Errorf(format, args...)
	}
	if r.Asked == nil {
		return no("the job doesn't ask")
	}
	job, err := j.reload(r)
	if err != nil {
		return no("%w", err)
	}
	account, refused := j.account(r.UID)
	if refused != nil {
		return no("%s", refused.Message)
	}
	if account.Name != r.Account || !slices.Contains(job.Accounts, account.Name) {
		return no("your account changed after the request was made")
	}
	if err := job.checkInputs(r.Inputs); err != nil {
		return no("%w", err)
	}
	args := fill(job.Args, r.Inputs, "")
	target, err := job.checkFiles(args, j.trusted)
	if err != nil {
		return no("%w", err)
	}
	if target != r.Asked.Target {
		return no("the job's program or folder changed after the request was made")
	}
	pins, err := job.pins(args)
	if err != nil {
		return no("%w", err)
	}
	if !maps.Equal(pins, r.Asked.Pins) {
		which := "a file of the job"
		for _, path := range slices.Sorted(maps.Keys(pins)) {
			if r.Asked.Pins[path] != pins[path] {
				which = path
				break
			}
		}
		return no("%s changed after the request was made", which)
	}
	return job, target, nil
}

// reload reads the job of a run again, if it is unchanged and on.
func (j *jobs) reload(r *jobRecord) (*loadedJob, error) {
	// As in tryStart.
	j.mu.Lock()
	defer j.mu.Unlock()
	job, err := loadJob(j.config.JobsDir, r.Job, j.trusted)
	if err != nil {
		return nil, fmt.Errorf("the job file can't be used: %w", err)
	}
	if job.sha256 != r.JobSHA256 {
		return nil, fmt.Errorf("the job file changed after the request was made")
	}
	state, err := j.state(r.Job, job.version)
	if err != nil {
		return nil, err
	}
	if !state.Enabled {
		return nil, fmt.Errorf("an admin switched the job %s off", r.Job)
	}
	return job, nil
}

// open marks a prepared run as one that waits for an answer. false: it was withdrawn or can't
// be stored, and has ended.
func (j *jobs) open(id string) bool {
	_, result, why := j.change(id, func(r *jobRecord) (string, string) {
		if r.Asked == nil || r.Asked.cancel {
			return runCancelled, "withdrawn"
		}
		r.Stage = stageOpen
		return "", ""
	})
	if result != "" {
		j.end(id, result, nil, why)
	}
	return result == ""
}

// change changes a run that hasn't ended, on disk first. When it can't be, result and why say
// how the run ends.
func (j *jobs) change(id string, f func(*jobRecord) (result, why string)) (next *jobRecord, result, why string) {
	j.mu.Lock()
	defer j.mu.Unlock()
	r := j.records[id]
	if r == nil || r.Result != nil {
		return nil, runNotRun, "the run has ended already"
	}
	next = r.clone()
	if result, why := f(next); result != "" {
		return nil, result, why
	}
	if err := j.save(next); err != nil {
		return nil, runNotRun, "the change can't be stored: " + err.Error()
	}
	j.records[id] = next
	j.changed.tell()
	return next, "", ""
}

// begin checks an approved run once more and marks it as started. After this, run has to
// follow, and it never can a second time.
func (j *jobs) begin(id string, answeredBy *string) (*jobRecord, Target, error) {
	no := func(err error) (*jobRecord, Target, error) { return nil, Target{}, err }
	r := j.get(id)
	if r == nil || r.Result != nil || r.Stage != stageOpen {
		return no(fmt.Errorf("the run doesn't wait for an answer any more"))
	}
	job, _, err := j.recheck(r)
	if err != nil {
		return no(err)
	}
	// Before the last look at the rest, because it takes the longest.
	if err := j.recheckFolders(job, r); err != nil {
		return no(err)
	}
	job, target, err := j.recheck(r)
	if err != nil {
		return no(err)
	}
	if job.savesPlan() {
		plan := j.planPath(id)
		if err := onlyChangeableBy(plan, j.trusted); err != nil {
			return no(err)
		}
		sum, err := hashFile(plan)
		if err != nil {
			return no(err)
		}
		if r.Asked.PlanSHA256 == nil || sum != *r.Asked.PlanSHA256 {
			return no(fmt.Errorf("the saved plan changed after the request was made"))
		}
	}
	boot, err := bootID()
	if err != nil {
		return no(err)
	}
	r, result, why := j.change(id, func(r *jobRecord) (string, string) {
		if r.Stage != stageOpen {
			return runNotRun, "it has started already"
		}
		now := time.Now().UTC()
		r.Stage, r.BeganAt, r.BootID, r.Asked.AnsweredBy = stageRunning, &now, boot, answeredBy
		return "", ""
	})
	if result != "" {
		return no(fmt.Errorf("%s", why))
	}
	auditLine(map[string]any{"event": "job_started", "id": id, "job": r.Job, "uid": r.UID, "account": r.Account,
		"inputs": r.Inputs, "argv": r.Argv, "job_sha256": r.JobSHA256, "plan_sha256": r.Asked.PlanSHA256,
		"approved_by": r.Asked.AnsweredBy})
	return r, target, nil
}

// close ends a run that waits for an answer and won't be run.
func (j *jobs) close(id, result string, why, by *string) {
	j.mu.Lock()
	r := j.records[id]
	if r == nil || r.Result != nil || r.Stage != stageOpen {
		j.mu.Unlock()
		return
	}
	if r.Asked != nil {
		r = r.clone()
		r.Asked.AnsweredBy = by
		j.records[id] = r
	}
	j.mu.Unlock()
	reason := ""
	if why != nil {
		reason = *why
	}
	j.end(id, result, nil, reason)
}

// cancel stops the preparation of the account's own run. found is false if there is none.
func (j *jobs) cancel(uid uint32, id string) (s Status, found bool, no *Refusal) {
	j.mu.Lock()
	defer j.mu.Unlock()
	r := j.records[id]
	if r == nil || r.Result != nil || r.Stage != stagePreparing || r.Asked == nil {
		return s, false, nil
	}
	if r, no = j.own(uid, id); no != nil {
		return s, true, no
	}
	r = r.clone()
	r.Asked.cancel = true
	j.records[id] = r
	return statusOfRun(r), true, nil
}

// openRuns are the runs that wait for an answer.
func (j *jobs) openRuns() (ids []string) {
	j.mu.Lock()
	defer j.mu.Unlock()
	for id, r := range j.records {
		if r.Result == nil && r.Stage == stageOpen {
			ids = append(ids, id)
		}
	}
	return ids
}

// run starts the program of a run and stays until it has ended.
func (j *jobs) run(r *jobRecord, target Target) {
	id := r.ID
	c, err := launch{sudo: j.config.SudoPath, user: "root", target: target, args: r.Argv[1:],
		output: func(stream string) string { return j.outputPath(id, stream) }, process: j.processPath(id)}.command()
	if err != nil {
		j.end(id, runNotRun, nil, err.Error())
		return
	}
	started, err := c.start()
	if err != nil {
		j.end(id, runNotRun, nil, fmt.Sprintf("%s can't be started: %v", j.config.SudoPath, err))
		return
	}
	deadline := time.Now().Add(time.Duration(r.TimeoutSeconds) * time.Second)
	if e, ok := readProcess(started.pid); ok {
		j.watch(id, e.process, started, deadline)
		return
	}
	// It hasn't been waited for, so it is in /proc unless that is broken.
	code, err := started.wait()
	exit := &code
	if err != nil {
		exit = nil
	}
	j.end(id, runCompleted, exit, "the job ran without a time limit: /proc can't be read")
}

// watch waits for the end of a run, or ends it when its time is up. Without a child it was
// started by an earlier service, which can't be asked how it went any more.
func (j *jobs) watch(id string, p process, c *child, deadline time.Time) {
	for pause := 5 * time.Millisecond; ; pause = min(2*pause, 250*time.Millisecond) {
		if c == nil {
			if !p.isRunning() {
				j.end(id, runUnknown, nil, unknownEnd)
				return
			}
		} else if code, ended, err := c.tryWait(); ended {
			j.end(id, runCompleted, &code, "")
			return
		} else if err != nil {
			log.Printf("can't wait for job run %s: %v", id, err)
		}
		left := time.Until(deadline)
		if left <= 0 {
			break
		}
		time.Sleep(min(pause, left))
	}
	p.stop(j.grace)
	if c != nil {
		_, _ = c.wait()
	}
	j.end(id, runTimedOut, nil, "it ran longer than its timeout_seconds and was stopped")
}

// end notes the end of a run. This happened, so it counts even if it can't be stored.
func (j *jobs) end(id, result string, code *int32, reason string) {
	j.mu.Lock()
	r := j.records[id]
	if r == nil || r.Result != nil {
		j.mu.Unlock()
		return
	}
	now := time.Now().UTC()
	r = r.clone()
	r.Result, r.ExitCode, r.EndedAt, r.Reason = &result, code, &now, nil
	if reason != "" {
		r.Reason = &reason
	}
	auditLine(map[string]any{"event": "job_ended", "id": id, "job": r.Job, "uid": r.UID, "account": r.Account,
		"inputs": r.Inputs, "result": result, "exit_code": code, "reason": r.Reason})
	j.records[id] = r
	if err := j.save(r); err != nil {
		log.Printf("can't store job run %s: %v", id, err)
	}
	j.removePlan(id)
	j.changed.tell()
	j.mu.Unlock()
	j.listener()
}

func (j *jobs) save(r *jobRecord) error {
	b, err := encodePretty(r)
	if err != nil {
		return err
	}
	return writeAtomic(join(j.dir(r.ID), "run.json"), b, 0o600)
}

func (j *jobs) prune(job string) {
	var ended []*jobRecord
	for _, r := range j.records {
		if r.Job == job && r.Result != nil {
			ended = append(ended, r)
		}
	}
	slices.SortFunc(ended, func(a, b *jobRecord) int { return earlier(a.StartedAt, b.StartedAt, a.ID, b.ID) })
	for _, r := range ended[:max(0, len(ended)-keptPerJob)] {
		if err := os.RemoveAll(j.dir(r.ID)); err != nil {
			log.Printf("can't remove job run %s: %v", r.ID, err)
			continue
		}
		delete(j.records, r.ID)
	}
}

// earlier compares times, and IDs when they are equal.
func earlier(a, b time.Time, idA, idB string) int {
	if c := a.Compare(b); c != 0 {
		return c
	}
	return strings.Compare(idA, idB)
}

// Off and on.

// state is the job's state for the file that is installed now. A new or changed file gets a
// new nonce, and a job that was off stays off.
//
// Call it with the lock held. State that can't be read is an error, so that a job that may be
// off doesn't start.
func (j *jobs) state(name, version string) (JobState, error) {
	var stored storedState
	err := readStored(join(j.states, name+".json"), &stored, "enabled", "nonce", "updated_at", "version")
	switch {
	case missing(err):
		return j.setState(name, version, true)
	case err != nil:
		return JobState{}, fmt.Errorf("whether the job is on can't be read: %w", err)
	case stored.Version == version:
		return stored.JobState, nil
	}
	return j.setState(name, version, stored.Enabled)
}

func (j *jobs) setState(name, version string, enabled bool) (JobState, error) {
	stored := storedState{JobState{enabled, randomID(), time.Now().UTC()}, version}
	b, err := encodePretty(stored)
	if err == nil {
		err = writeAtomic(join(j.states, name+".json"), b, 0o600)
	}
	if err != nil {
		return JobState{}, fmt.Errorf("the job's state can't be stored: %w", err)
	}
	auditLine(map[string]any{"event": "job_state", "job": name, "enabled": enabled})
	return stored.JobState, nil
}

// version is that of the installed file. "": it is broken, but can be switched off.
func (j *jobs) version(name string) (version, description string) {
	if job, err := loadJob(j.config.JobsDir, name, j.trusted); err == nil {
		return job.version, job.Description
	}
	return "", ""
}

// setEnabled switches a job off or on. Only root can: an admin with sudo, or an agent's
// request that an admin approved. A run in progress goes on.
func (j *jobs) setEnabled(uid uint32, name string, enabled bool) *Refusal {
	if uid != 0 {
		return refuse("not_allowed", "only root can switch a job off or on")
	}
	if !j.installed(name) {
		return refuse("not_found", "there is no such job")
	}
	j.mu.Lock()
	version, _ := j.version(name)
	_, err := j.setState(name, version, enabled)
	j.mu.Unlock()
	if err != nil {
		return refuse("internal", err.Error())
	}
	j.listener()
	return nil
}

// switchOff switches a job off for an admin elsewhere, whose signature was checked, if nonce
// is still the job's. why says why it isn't switched. A run in progress goes on. There is no
// such way to switch a job on.
func (j *jobs) switchOff(name, nonce string) (why string, err error) {
	if !j.installed(name) {
		return "this machine has no such job", nil
	}
	// From the comparison to the new nonce, so that each is used once.
	j.mu.Lock()
	defer j.mu.Unlock()
	version, _ := j.version(name)
	current, err := j.state(name, version)
	if err != nil {
		return "", err
	}
	if nonce == "" || nonce != current.Nonce {
		return "the job was switched or changed since", nil
	}
	_, err = j.setState(name, version, false)
	return "", err
}

// report is what approvers elsewhere are told about a job: its state and its latest runs,
// newest first and never with their output.
func (j *jobs) report(machineID, name string, limit int) (*wire.FixedJobState, []*wire.FixedJobRun, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	// A job with a broken file doesn't start, but it can be switched off.
	version, description := j.version(name)
	state, err := j.state(name, version)
	if err != nil {
		return nil, nil, err
	}
	var runs []*wire.FixedJobRun
	for _, r := range j.records {
		if r.Job == name {
			if run := published(machineID, r); run != nil {
				runs = append(runs, run)
			}
		}
	}
	slices.SortFunc(runs, func(a, b *wire.FixedJobRun) int {
		return earlier(b.StartedAt.AsTime(), a.StartedAt.AsTime(), b.Id, a.Id)
	})
	return &wire.FixedJobState{MachineId: machineID, JobName: name, Enabled: state.Enabled, Nonce: state.Nonce,
		UpdatedAt: wire.At(state.UpdatedAt), Description: description}, runs[:min(limit, len(runs))], nil
}

// Looking.

// list are the jobs the account may start; all of them for root and admins.
func (j *jobs) list(uid uint32) ([]JobInfo, *Refusal) {
	account, no := j.account(uid)
	if no != nil {
		return nil, no
	}
	all := j.seesAll(account)
	names, err := JobNames(j.config.JobsDir)
	if err != nil {
		return nil, refuse("internal", err.Error())
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	found := []JobInfo{}
	for _, name := range names {
		info := JobInfo{Name: name}
		if busy := j.running(name); busy != nil {
			info.Running, info.Stage = &busy.ID, &busy.Stage
		}
		job, err := loadJob(j.config.JobsDir, name, j.trusted)
		if err != nil && !all || err == nil && !all && !slices.Contains(job.Accounts, account.Name) {
			continue
		}
		if err == nil {
			info.Definition = job.Definition
			var state JobState
			if state, err = j.state(name, job.version); err == nil {
				info.State = &state
			}
		}
		if err != nil {
			why := err.Error()
			info.Error = &why
		}
		found = append(found, info)
	}
	return found, nil
}

// recent are the latest runs, newest first: the account's own, or all of them for root and
// admins.
func (j *jobs) recent(uid uint32, job *string) ([]JobRun, *Refusal) {
	account, no := j.account(uid)
	if no != nil {
		return nil, no
	}
	all := j.seesAll(account)
	j.mu.Lock()
	defer j.mu.Unlock()
	runs := []JobRun{}
	for _, r := range j.records {
		if (all || r.isOf(account)) && (job == nil || r.Job == *job) {
			runs = append(runs, r.JobRun)
		}
	}
	slices.SortFunc(runs, func(a, b JobRun) int { return earlier(b.StartedAt, a.StartedAt, b.ID, a.ID) })
	return runs[:min(keptPerJob, len(runs))], nil
}

// hasRun: id is a job's run and not a request.
func (j *jobs) hasRun(id string) bool { return j.get(id) != nil }

func (r *jobRecord) isOf(a *Account) bool { return r.UID == a.UID && r.Account == a.Name }

// own is the account's own run; any for root. Others' look like none at all.
func (j *jobs) own(uid uint32, id string) (*jobRecord, *Refusal) {
	account, no := j.account(uid)
	if no != nil {
		return nil, no
	}
	if r := j.records[id]; r != nil && (uid == 0 || r.isOf(account)) {
		return r, nil
	}
	return nil, refuse("not_found", "you have no such request")
}

// wait is the status of a run, once it has ended or after limit.
func (j *jobs) wait(uid uint32, id string, limit time.Duration) (Status, *Refusal) {
	deadline := time.Now().Add(limit)
	j.mu.Lock()
	defer j.mu.Unlock()
	for {
		r, no := j.own(uid, id)
		if no != nil {
			return Status{}, no
		}
		s, left := statusOfRun(r), time.Until(deadline)
		if s.ended() || left <= 0 {
			return s, nil
		}
		j.changed.wait(&j.mu, left)
	}
}

func (j *jobs) output(uid uint32, id, stream string, offset uint64) ([]byte, *Refusal) {
	j.mu.Lock()
	_, no := j.own(uid, id)
	j.mu.Unlock()
	if no != nil {
		return nil, no
	}
	return readOutput(j.outputPath(id, stream), offset)
}

// readyOf is what is known of a run without its preview.
func readyOf(r *jobRecord) ready {
	return ready{uid: r.UID, account: r.Account, job: r.Job, inputs: r.Inputs, target: r.Asked.Target, argv: r.Argv,
		warnings: []string{}, notifyAgentID: r.Asked.NotifyAgentID}
}

// about is what an admin reads above the preview. It comes first, so nothing that the
// preparation prints can pass for it.
func about(d *Definition, r *jobRecord) string {
	var text strings.Builder
	fmt.Fprintf(&text, "Job: %s\nDescription: %s\n", d.Name, d.Description)
	for _, name := range slices.Sorted(maps.Keys(r.Inputs)) {
		fmt.Fprintf(&text, "Input %s: %s\n", name, r.Inputs[name])
	}
	if p := d.Preparation; p != nil {
		fmt.Fprintf(&text, "Preview made by the account: %s\n", p.Account)
		if r.Asked.PlanSHA256 != nil {
			fmt.Fprintf(&text, "SHA-256 of the saved plan: %s\n", *r.Asked.PlanSHA256)
		}
		fmt.Fprintf(&text, "\nWhat follows was printed by %s:\n\n", p.Account)
	}
	return text.String()
}

// running is the job's run in progress. Call it with the lock held.
func (j *jobs) running(job string) *jobRecord {
	for _, r := range j.records {
		if r.Job == job && r.Result == nil {
			return r
		}
	}
	return nil
}

// published is a run as approvers elsewhere see it. nil for a job that asks every time and
// wasn't started, whether it is still being prepared, waits or was refused: it is no run, and
// without a result it would look like one that is going on.
func published(machineID string, r *jobRecord) *wire.FixedJobRun {
	started := &r.StartedAt
	if r.Asked != nil {
		started = r.BeganAt
	}
	if started == nil {
		return nil
	}
	run := &wire.FixedJobRun{Id: r.ID, MachineId: machineID, JobName: r.Job, Requester: r.Account,
		StartedAt: wire.At(*started), ExitCode: r.ExitCode}
	for _, name := range slices.Sorted(maps.Keys(r.Inputs)) {
		run.Inputs = append(run.Inputs, &wire.FixedJobInput{Name: name, Value: r.Inputs[name]})
	}
	if r.EndedAt != nil {
		run.FinishedAt = wire.At(*r.EndedAt)
	}
	if r.Result != nil {
		switch run.Result = *r.Result; run.Result {
		case runCompleted, runTimedOut:
		default:
			// The contract has no word for "never started", and this one never passes for a
			// success.
			run.Result = runUnknown
		}
	}
	return run
}

func statusOfRun(r *jobRecord) Status {
	s := Status{ID: r.ID, State: r.Stage, ExitCode: r.ExitCode, Reason: r.Reason}
	if r.Result != nil {
		s.State = *r.Result
	}
	if r.Asked != nil {
		s.AnsweredBy = r.Asked.AnsweredBy
	}
	return s
}
