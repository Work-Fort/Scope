// SPDX-License-Identifier: Apache-2.0

package desktop

import (
	"log/slog"
	"os"
	"sync"
	"time"
)

const (
	// EndLimit is for the whole end of WorkFort. Closing isolated browsers and giving
	// devices back take up to 3 seconds each.
	EndLimit = 10 * time.Second
	// slowPhase is how long a part may take to end without a line in the log.
	slowPhase = time.Second
	// traceLimit keeps a disk that hangs from holding up the exit.
	traceLimit = 2 * time.Second
)

// Ending watches the end of WorkFort, from the wish to quit to the end of the process.
// If that takes too long, the stacks go to the log and the process ends all the same.
// A nil Ending only runs the phases.
type Ending struct {
	limit time.Duration
	trace func(why string)
	exit  func(forced bool)

	mu    sync.Mutex
	timer *time.Timer // nil before Begin
	until time.Time
	begun time.Time
	phase string
	done  bool // by End, or given up
	given bool
}

// NewEnding: trace writes all stacks down. exit ends the process and doesn't return;
// forced is for a second SIGTERM, which waits for nothing.
func NewEnding(limit time.Duration, trace func(why string), exit func(forced bool)) *Ending {
	return &Ending{limit: limit, trace: trace, exit: exit, phase: "main loop"}
}

// Begin starts the clock. Call it with every wish to quit: only the first counts.
func (e *Ending) Begin() {
	if e == nil {
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.timer == nil && !e.done {
		e.begun = time.Now()
		e.allow(e.limit)
	}
}

// allow sets how much time is left. With e.mu.
func (e *Ending) allow(left time.Duration) {
	if e.timer != nil {
		e.timer.Stop()
	}
	e.until = time.Now().Add(left)
	e.timer = time.AfterFunc(left, e.late)
}

// Phase runs one part of the end.
func (e *Ending) Phase(name string, f func()) { e.run(name, 0, f) }

// LongPhase is Phase for a part with a limit of its own, which doesn't count for the rest.
func (e *Ending) LongPhase(name string, limit time.Duration, f func()) { e.run(name, limit, f) }

func (e *Ending) run(name string, limit time.Duration, f func()) {
	if e == nil {
		f()
		return
	}
	e.Begin()
	start := time.Now()
	e.mu.Lock()
	e.phase = name
	left := e.until.Sub(start)
	if limit > 0 && !e.done {
		e.allow(limit)
	}
	e.mu.Unlock()
	slog.Debug("quitting", "phase", name)
	f()
	took := time.Since(start)
	e.mu.Lock()
	e.phase = "after " + name
	if limit > 0 && !e.done {
		e.allow(left)
	}
	e.mu.Unlock()
	if took >= slowPhase {
		slog.Info("quitting: a part was slow", "phase", name, "took", took.Round(time.Millisecond))
	} else {
		slog.Debug("quitting: ended", "phase", name, "took", took)
	}
}

// End stops the clock. It doesn't return if the process is being ended already.
func (e *Ending) End() {
	if e == nil {
		return
	}
	e.mu.Lock()
	given := e.given
	e.done = true
	if e.timer != nil {
		e.timer.Stop()
		if !given {
			slog.Info("quit", "took", time.Since(e.begun).Round(time.Millisecond))
		}
	}
	e.mu.Unlock()
	if given {
		select {}
	}
}

// late is called when the time is up.
func (e *Ending) late() {
	e.mu.Lock()
	// The timer of a phase that ended just now may still get here.
	if e.done || time.Now().Before(e.until) {
		e.mu.Unlock()
		return
	}
	e.done, e.given = true, true
	phase, took := e.phase, time.Since(e.begun)
	e.mu.Unlock()
	slog.Error("quitting takes too long: ending WorkFort now", "phase", phase, "took", took.Round(time.Millisecond))
	e.leave("quitting hangs in: "+phase, false)
}

func (e *Ending) leave(why string, forced bool) {
	written := make(chan struct{})
	go func() { e.trace(why); close(written) }()
	select {
	case <-written:
	case <-time.After(traceLimit):
	}
	e.exit(forced)
}

// Signals quits on the first SIGTERM (systemctl --user stop, the end of the session) as
// the menu does, so that everything is cleaned up. The second ends the process at once.
// It needs no other part of WorkFort, as those may hang, and goes on until the process ends.
func (e *Ending) Signals(term <-chan os.Signal, quit func()) {
	<-term
	slog.Info("SIGTERM: quitting")
	e.Begin()
	quit()
	<-term
	e.mu.Lock()
	phase := e.phase
	e.done, e.given = true, true
	e.mu.Unlock()
	slog.Error("second SIGTERM: ending WorkFort now", "phase", phase)
	e.leave("second SIGTERM while quitting, in: "+phase, true)
}
