// SPDX-License-Identifier: Apache-2.0

//go:build linux

package deviced

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/sentinelv1"
)

// An operation runs at most once. It is on the disk before the Fort hears that the computer
// takes it, and is RUNNING there before anything starts. So after a crash it is certain
// that one that is only CLAIMED never ran, and one that is RUNNING is looked at.

// operation is one that this computer took.
type operation struct {
	ID      string                          `json:"operation_id"`
	Rollout string                          `json:"rollout_id,omitempty"`
	Action  *action                         `json:"action"`
	SHA256  string                          `json:"normalized_action_sha256"`
	State   sentinelv1.DeviceOperationState `json:"state"`
	// Taken: the Fort knows that this computer has it.
	Taken bool `json:"taken,omitempty"`
	// Reported: the Fort has this state.
	Reported bool `json:"reported,omitempty"`

	PreBoot  string `json:"pre_boot_id,omitempty"`
	PostBoot string `json:"post_boot_id,omitempty"`
	// PID and Started are the program that runs, also across a restart of the service.
	PID     int    `json:"pid,omitempty"`
	Started uint64 `json:"pid_started,omitempty"`

	ExitCode  *int32                   `json:"exit_code,omitempty"`
	Failure   sentinelv1.FailureReason `json:"failure_reason,omitempty"`
	Detail    string                   `json:"failure_detail,omitempty"`
	Reboot    bool                     `json:"reboot_required,omitempty"`
	CheckedAt time.Time                `json:"checked_at,omitzero"`

	// Ends are where the chunks of the output end in its file. A chunk never changes.
	Ends []int64 `json:"chunk_ends,omitempty"`
	// Sent is how many of them the Fort has.
	Sent int64 `json:"chunks_sent,omitempty"`

	look time.Time // not before, if nobody could tell what became of it
}

// action is a NormalizedAction on the disk.
type action struct{ *sentinelv1.NormalizedAction }

func (a action) MarshalJSON() ([]byte, error) { return sentinelv1.Encode(a.NormalizedAction) }
func (a *action) UnmarshalJSON(b []byte) error {
	a.NormalizedAction = new(sentinelv1.NormalizedAction)
	return sentinelv1.DecodeStrict(b, a.NormalizedAction)
}

func (o *operation) ended() bool {
	return o.State == sentinelv1.OperationSucceeded || o.State == sentinelv1.OperationFailed
}

// open: something may be running, or it isn't known what became of it.
func (o *operation) open() bool {
	return o.State == sentinelv1.OperationRunning || o.State == sentinelv1.OperationVerifying || o.State == sentinelv1.OperationUncertain
}

// becomes changes the state, which the Fort then has to hear.
func (o *operation) becomes(s sentinelv1.DeviceOperationState) { o.State, o.Reported = s, false }

func (o *operation) fails(why sentinelv1.FailureReason, detail string) {
	o.becomes(sentinelv1.OperationFailed)
	o.Failure, o.Detail = why, detail
}

// file is the output. The ID is the Fort's, and so no part of a path.
func (o *operation) file(s store) string { return s.private(outputDir + "/" + digest([]byte(o.ID))) }

// alive: the program that the operation started still runs. Its number may be another's now.
func (o *operation) alive() bool {
	started, ok := processStart(o.PID)
	return ok && started == o.Started
}

// processStart is when a process that hasn't ended started, in ticks since the computer did.
func processStart(pid int) (uint64, bool) {
	if pid <= 0 {
		return 0, false
	}
	b, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return 0, false
	}
	f := strings.Fields(string(b[bytes.LastIndexByte(b, ')')+1:])) // the name may have spaces
	if len(f) < 20 || f[0] == "Z" || f[0] == "X" {
		return 0, false
	}
	n, err := strconv.ParseUint(f[19], 10, 64)
	return n, err == nil
}

// diagnostics are all questions that a Fort can ask, and the codes with an answer.
func diagnostic(p packages, a *sentinelv1.DiagnosticAction) (argv []string, fine []int, err error) {
	switch a.Kind {
	case sentinelv1.DiagnosticPackageVersions:
		if p == nil || len(a.PackageNames) == 0 || !all(a.PackageNames, packageName) {
			return nil, nil, errUnsupported
		}
		// Another code counts those that aren't installed, which is an answer too.
		return p.versions(a.PackageNames), nil, nil
	case sentinelv1.DiagnosticPendingUpdates:
		if p == nil {
			return nil, nil, errUnsupported
		}
		if p.kind() == sentinelv1.ManagerDnf {
			return p.pending(), []int{0, 100}, nil
		}
		return p.pending(), []int{0, 1}, nil
	case sentinelv1.DiagnosticServiceStatus:
		return []string{"systemctl", "--no-pager", "--plain", "--all", "--type=service", "list-units"}, []int{0}, nil
	case sentinelv1.DiagnosticSystemLog:
		return []string{"journalctl", "--no-pager", "--lines=1000"}, []int{0}, nil
	case sentinelv1.DiagnosticDiskSpace:
		return []string{"df", "--human-readable", "--print-type"}, []int{0}, nil
	}
	return nil, nil, errUnsupported
}

var errStopping = errors.New("the service ends before the program")

const unsupported = "This computer can't do that."

// perform does an operation that was just taken. Only the goroutine of the work calls it.
func (d *daemon) perform(ctx context.Context, o *operation) {
	a := o.Action.NormalizedAction
	refuse := func() { d.change(o, func() { o.fails(sentinelv1.FailureUnknown, unsupported) }) }
	switch {
	case a.GetRestart() != nil:
		d.change(o, func() { o.Reboot = true; o.becomes(sentinelv1.OperationWaitingForRestart) })
	case a.GetDiagnostic() != nil:
		argv, fine, err := diagnostic(d.packages, a.GetDiagnostic())
		if err != nil {
			refuse()
			return
		}
		ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
		defer cancel()
		code, err := d.execute(ctx, o, argv)
		if ctx.Err() != nil && d.stopping() {
			return // it stays RUNNING on the disk
		}
		d.change(o, func() {
			o.ExitCode = code
			if err != nil || code == nil || fine != nil && !slices.Contains(fine, int(*code)) {
				o.fails(sentinelv1.FailureUnknown, "")
				return
			}
			o.CheckedAt = d.now()
			o.becomes(sentinelv1.OperationSucceeded)
		})
	case a.GetFullUpgrade() != nil || a.GetTargetedUpdate() != nil:
		if d.packages == nil {
			refuse()
			return
		}
		argv, err := d.packages.update(a)
		if err != nil {
			refuse()
			return
		}
		// Without ctx: stopping the service must not break an installation.
		code, err := d.execute(context.WithoutCancel(ctx), o, argv)
		if errors.Is(err, errStopping) {
			return // the next service finds it RUNNING
		}
		if err != nil && code == nil && o.PID == 0 {
			d.change(o, func() { o.fails(sentinelv1.FailureUnknown, err.Error()) })
			return
		}
		d.change(o, func() { o.ExitCode = code })
		d.examine(ctx, o)
	default:
		// Also a ManagedAction: no admin has put one on this computer, and nothing that the
		// Fort sends is run as a command.
		refuse()
	}
}

// execute runs argv with its output in the operation's file, and waits for it. A nil code
// without an error means that it was stopped by a signal.
func (d *daemon) execute(ctx context.Context, o *operation, argv []string) (*int32, error) {
	// RUNNING is on the disk first.
	if err := d.change(o, func() { o.becomes(sentinelv1.OperationRunning) }); err != nil {
		return nil, err
	}
	out, err := os.OpenFile(o.file(d.store), os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, err
	}
	defer out.Close()
	c := exec.CommandContext(ctx, argv[0], argv[1:]...)
	// A file and a session of its own, so that it goes on when the service ends, as when
	// the update is one of the service itself.
	c.Env, c.Stdout, c.Stderr, c.Dir, c.SysProcAttr = fixedEnv, out, out, "/", &syscall.SysProcAttr{Setsid: true}
	c.Path = d.find(argv[0])
	c.Err = nil
	if err := c.Start(); err != nil {
		return nil, err
	}
	started, _ := processStart(c.Process.Pid)
	_ = d.change(o, func() { o.PID, o.Started = c.Process.Pid, started })
	ended := make(chan error, 1)
	go func() { ended <- c.Wait() }()
	select {
	case err = <-ended:
	case <-d.stop:
		if ctx.Err() == nil {
			return nil, errStopping // it goes on by itself
		}
		err = <-ended
	}
	if code := c.ProcessState.ExitCode(); code >= 0 {
		n := int32(code)
		return &n, nil
	}
	return nil, err
}

// examine finds out what became of an operation, by looking at the computer.
func (d *daemon) examine(ctx context.Context, o *operation) {
	for o.alive() {
		if !pause(ctx, d.poll) {
			return
		}
	}
	boot := d.machine.bootID()
	a := o.Action.NormalizedAction
	restarted := boot != "" && o.PreBoot != "" && boot != o.PreBoot
	switch {
	case a.GetRestart() != nil:
		d.change(o, func() {
			o.PostBoot, o.CheckedAt = boot, d.now()
			if restarted {
				o.becomes(sentinelv1.OperationSucceeded)
			} else {
				o.fails(sentinelv1.FailureUnknown, "")
			}
		})
		return
	case a.GetFullUpgrade() == nil && a.GetTargetedUpdate() == nil:
		// A question, which changed nothing.
		d.change(o, func() { o.fails(sentinelv1.FailureUnknown, "It was interrupted.") })
		return
	case o.ExitCode != nil && *o.ExitCode != 0:
		why := reason(tail(o.file(d.store)))
		d.change(o, func() { o.fails(why, "") })
		return
	case d.packages == nil:
		d.unclear(o, errUnsupported)
		return
	}
	d.change(o, func() { o.becomes(sentinelv1.OperationVerifying) })
	d.nudge()
	done, err := d.packages.done(ctx, a)
	if ctx.Err() != nil && d.stopping() {
		return
	}
	if err != nil {
		d.unclear(o, err)
		return
	}
	stale := done && !restarted && d.packages.stale(ctx)
	d.change(o, func() {
		o.CheckedAt, o.Detail = d.now(), ""
		switch {
		case !done:
			o.fails(sentinelv1.FailureVerificationFailed, "")
		case stale:
			o.Reboot = true
			o.becomes(sentinelv1.OperationWaitingForRestart)
		default:
			if restarted {
				o.PostBoot = boot
			}
			o.becomes(sentinelv1.OperationSucceeded)
		}
		d.updates.Tried = time.Time{} // there are others now
	})
}

// unclear: nobody can tell. It is looked at again later, and never done again.
func (d *daemon) unclear(o *operation, why error) {
	d.change(o, func() {
		o.becomes(sentinelv1.OperationUncertain)
		o.Detail = fmt.Sprint(why)
		o.look = d.now().Add(5 * time.Minute)
	})
}

// reason says why an update failed, only where the package manager says so itself.
func reason(out string) sentinelv1.FailureReason {
	has := func(words ...string) bool {
		return slices.ContainsFunc(words, func(w string) bool { return strings.Contains(out, w) })
	}
	switch {
	case has("No space left on device", "not enough free disk space", "more space needed on the"):
		return sentinelv1.FailureDiskFull
	case has("conflicting files", "exists in filesystem", "conflicts with file from package", "unresolvable package conflicts", "are in conflict"):
		return sentinelv1.FailurePackageConflict
	case has("failed retrieving file", "failed to retrieve some files", "Could not resolve host", "Failed to download", "All mirrors were tried"):
		return sentinelv1.FailureDownloadFailed
	}
	return sentinelv1.FailureUnknown
}

func tail(path string) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	if end, err := f.Seek(0, io.SeekEnd); err == nil {
		_, _ = f.Seek(max(0, end-64<<10), io.SeekStart)
	}
	b, _ := io.ReadAll(f)
	return string(b)
}

const maxChunk = 64 << 10

// cut makes chunks of what the output has grown by.
func (o *operation) cut(size int64) (changed bool) {
	last := int64(0)
	if n := len(o.Ends); n > 0 {
		last = o.Ends[n-1]
	}
	for last < size {
		last = min(last+maxChunk, size)
		o.Ends = append(o.Ends, last)
		changed = true
	}
	return changed
}

// chunks are the next ones that the Fort doesn't have.
func (o *operation) chunks(s store, most int) (out []*sentinelv1.OutputChunk, err error) {
	if int(o.Sent) >= len(o.Ends) {
		return nil, nil
	}
	f, err := os.Open(o.file(s))
	if err != nil {
		return nil, err
	}
	defer f.Close()
	for i := int(o.Sent); i < len(o.Ends) && len(out) < most; i++ {
		from := int64(0)
		if i > 0 {
			from = o.Ends[i-1]
		}
		b := make([]byte, o.Ends[i]-from)
		if _, err := f.ReadAt(b, from); err != nil && !errors.Is(err, io.EOF) {
			return nil, err
		}
		out = append(out, &sentinelv1.OutputChunk{Sequence: int64(i + 1), Stream: sentinelv1.OutputStdout, Data: b})
	}
	return out, nil
}

// result is the report of an operation.
func (o *operation) result(generation int64, output []*sentinelv1.OutputChunk) *sentinelv1.ReportResultRequest {
	r := &sentinelv1.ReportResultRequest{EnrollmentGeneration: generation, OperationId: o.ID, NormalizedActionSha256: o.SHA256, State: o.State,
		Output: output, ExitCode: o.ExitCode, RebootRequired: o.Reboot, PreBootId: o.PreBoot, PostBootId: o.PostBoot}
	switch o.State {
	case sentinelv1.OperationSucceeded:
		r.Verification = &sentinelv1.VerificationResult{Outcome: sentinelv1.VerificationPassed, CheckedAt: sentinelv1.At(o.CheckedAt)}
	case sentinelv1.OperationFailed:
		r.FailureReason = o.Failure
		if o.Failure == sentinelv1.FailureVerificationFailed {
			r.Verification = &sentinelv1.VerificationResult{Outcome: sentinelv1.VerificationFailed, CheckedAt: sentinelv1.At(o.CheckedAt)}
		}
	}
	if o.State == sentinelv1.OperationFailed || o.State == sentinelv1.OperationUncertain {
		detail := []rune(clean(o.Detail))
		r.FailureDetail = string(detail[:min(len(detail), 1000)])
	}
	return r
}
