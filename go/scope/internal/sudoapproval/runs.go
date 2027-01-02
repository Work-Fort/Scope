// SPDX-License-Identifier: Apache-2.0

package sudoapproval

import (
	"cmp"
	"context"
	"errors"
	"slices"
	"time"
)

// How the requests go on that the user approved: what the root service says of them, and
// their output. The messages are the ones in internal/sudoapprover/runs.go.

const (
	// runsKept is how long after its approval a run that has ended is kept: all of today,
	// in any time zone, also on a day of 25 hours. The page shows those of today.
	runsKept = 25 * time.Hour
	// outputTimeout is for one part of the output, read on this machine.
	outputTimeout = 10 * time.Second

	runRunning = "running"
)

var errOutput = errors.New("The output can't be read.")

// runsFrame asks the service to tell of runs. An older one refuses it, and then there are none.
type runsFrame struct {
	Type string `json:"type"` // "runs"
}

// runFrame is where an approved request stands ("run").
type runFrame struct {
	ID         string     `json:"id"`
	Host       string     `json:"host"`
	Requester  string     `json:"requester"`
	Argv       []string   `json:"argv"`
	IsScript   bool       `json:"is_script"`
	ApprovedAt *time.Time `json:"approved_at"`
	StartedAt  *time.Time `json:"started_at"`
	EndedAt    *time.Time `json:"ended_at"`
	State      string     `json:"state"`
	ExitCode   *int32     `json:"exit_code"`
	TimedOut   bool       `json:"timed_out"`
	Reason     *string    `json:"reason"`
	ResultRead bool       `json:"result_read"`
}

// outputFrame asks for a part of the output, and is the answer ("run_output").
type outputFrame struct {
	Type   string `json:"type"`
	ID     string `json:"id"`
	Stream string `json:"stream"`
	Offset uint64 `json:"offset"`
	Size   uint64 `json:"size"`
	Data   []byte `json:"data"`
	Error  string `json:"error"`
}

// outputPart is that for the page.
type outputPart struct {
	// Size is how much there is so far.
	Size uint64 `json:"size"`
	Data []byte `json:"data"` // Base64. Empty at the end.
}

// runItem is an approved request in the list, and all that the window shows of it but the
// output.
type runItem struct {
	ID        string `json:"id"`
	Requester string `json:"requester"`
	Host      string `json:"host"`
	Command   string `json:"command"`
	IsScript  bool   `json:"is_script"`
	// State is running, completed or not_run.
	State string `json:"state"`
	// Milliseconds since 1970.
	ApprovedAt *int64  `json:"approved_at"`
	StartedAt  *int64  `json:"started_at"`
	EndedAt    *int64  `json:"ended_at"`
	ExitCode   *int32  `json:"exit_code"`
	TimedOut   bool    `json:"timed_out"`
	Reason     *string `json:"reason"`
	// ResultRead: the agent was given the result.
	ResultRead bool `json:"result_read"`
}

func (a *approvals) findRun(id string) *runFrame {
	for _, r := range a.runs {
		if r.ID == id {
			return r
		}
	}
	return nil
}

// run: an approved request goes on, or one from before the connection.
func (a *approvals) run(r *runFrame) []effect {
	if r.ID == "" || r.ApprovedAt == nil {
		return nil
	}
	a.runs = slices.DeleteFunc(a.runs, func(old *runFrame) bool {
		return old.ID == r.ID || old.State != runRunning && time.Since(*old.ApprovedAt) > runsKept && a.view.id != old.ID
	})
	a.runs = append(a.runs, r)
	return []effect{a.changed()}
}

// runItems has those that are running first, and the latest first.
func (a *approvals) runItems() []runItem {
	runs := slices.Clone(a.runs)
	rank := func(r *runFrame) int {
		if r.State == runRunning {
			return 0
		}
		return 1
	}
	slices.SortStableFunc(runs, func(x, y *runFrame) int {
		return cmp.Or(rank(x)-rank(y), y.ApprovedAt.Compare(*x.ApprovedAt))
	})
	items := []runItem{}
	for _, r := range runs {
		items = append(items, runItem{ID: r.ID, Requester: r.Requester, Host: r.Host, Command: oneLine(r.Argv), IsScript: r.IsScript,
			State: r.State, ApprovedAt: millis(r.ApprovedAt), StartedAt: millis(r.StartedAt), EndedAt: millis(r.EndedAt),
			ExitCode: r.ExitCode, TimedOut: r.TimedOut, Reason: r.Reason, ResultRead: r.ResultRead})
	}
	return items
}

// outputKey says which answer belongs to which question.
type outputKey struct {
	id, stream string
	offset     uint64
}

// readOutput asks the service for a part of a run's output.
func (h *hub) readOutput(ctx context.Context, id, stream string, offset uint64) (*outputPart, error) {
	key, answer := outputKey{id, stream, offset}, make(chan *outputFrame, 1)
	h.mu.Lock()
	sent := h.sendLocked(&struct {
		Type   string `json:"type"`
		ID     string `json:"id"`
		Stream string `json:"stream"`
		Offset uint64 `json:"offset"`
	}{"run_output", id, stream, offset})
	if sent {
		h.outputs[key] = append(h.outputs[key], answer)
	}
	h.mu.Unlock()
	if !sent {
		return nil, errUnreachable
	}
	ctx, cancel := context.WithTimeout(ctx, outputTimeout)
	defer cancel()
	select {
	case f, ok := <-answer:
		switch {
		case !ok:
			return nil, errUnreachable
		case f.Error != "":
			return nil, errOutput
		}
		return &outputPart{Size: f.Size, Data: f.Data}, nil
	case <-ctx.Done():
		h.mu.Lock()
		defer h.mu.Unlock()
		h.outputs[key] = slices.DeleteFunc(h.outputs[key], func(c chan *outputFrame) bool { return c == answer })
		if len(h.outputs[key]) == 0 {
			delete(h.outputs, key)
		}
		return nil, errOutput
	}
}

// gotOutput hands an answer on to whoever asked first.
func (h *hub) gotOutput(f *outputFrame) {
	h.mu.Lock()
	defer h.mu.Unlock()
	key := outputKey{f.ID, f.Stream, f.Offset}
	waiting := h.outputs[key]
	if len(waiting) == 0 {
		return
	}
	waiting[0] <- f
	if h.outputs[key] = waiting[1:]; len(waiting) == 1 {
		delete(h.outputs, key)
	}
}

// forgetOutputs ends all waiting: the connection is gone. Call it with h.mu held.
func (h *hub) forgetOutputs() {
	for _, waiting := range h.outputs {
		for _, answer := range waiting {
			close(answer)
		}
	}
	clear(h.outputs)
}
