// SPDX-License-Identifier: Apache-2.0

package desktop

import (
	"bytes"
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"testing/synctest"
	"time"
)

// endingRig notes what an Ending does, and when.
type endingRig struct {
	*Ending
	start time.Time

	mu    sync.Mutex
	notes []string
}

func (r *endingRig) note(s string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.notes = append(r.notes, time.Since(r.start).String()+" "+s)
}

func (r *endingRig) want(t *testing.T, want ...string) {
	t.Helper()
	synctest.Wait()
	r.mu.Lock()
	defer r.mu.Unlock()
	if !slices.Equal(r.notes, want) {
		t.Errorf("got %q, want %q", r.notes, want)
	}
}

func newEndingRig(t *testing.T) *endingRig {
	r := &endingRig{start: time.Now()}
	r.Ending = NewEnding(10*time.Second, func(why string) { r.note("trace: " + why) }, func(forced bool) {
		if forced {
			r.note("exit forced")
		} else {
			r.note("exit")
		}
	})
	return r
}

func TestAnEndThatHangsIsCutOff(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newEndingRig(t)
		time.Sleep(time.Hour)
		r.want(t) // no wish to quit
		r.start = time.Now()
		r.Begin()
		time.Sleep(4 * time.Second)
		r.Begin() // doesn't start the clock again
		r.Phase("quick", func() { time.Sleep(time.Second) })
		stuck := make(chan struct{})
		go r.Phase("stuck", func() { <-stuck })
		time.Sleep(4900 * time.Millisecond)
		r.want(t)
		time.Sleep(time.Hour)
		r.want(t, "10s trace: quitting hangs in: stuck", "10s exit")
		close(stuck)
	})
}

func TestTheMainLoopCountsToo(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newEndingRig(t)
		r.Begin()
		time.Sleep(time.Minute)
		r.want(t, "10s trace: quitting hangs in: main loop", "10s exit")
	})
}

func TestAnEndInTimeIsLeftAlone(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newEndingRig(t)
		r.Phase("a", func() { time.Sleep(9 * time.Second) })
		// A part with its own limit, such as the containers', doesn't count for the rest.
		r.LongPhase("long", time.Minute, func() { time.Sleep(50 * time.Second) })
		r.Phase("b", func() { time.Sleep(900 * time.Millisecond) })
		r.End()
		time.Sleep(time.Hour)
		r.want(t)
	})
	synctest.Test(t, func(t *testing.T) {
		r := newEndingRig(t)
		r.Phase("a", func() { time.Sleep(9 * time.Second) })
		r.LongPhase("long", time.Minute, func() { time.Sleep(50 * time.Second) })
		stuck := make(chan struct{})
		go r.Phase("b", func() { <-stuck })
		time.Sleep(time.Hour)
		r.want(t, "1m0s trace: quitting hangs in: b", "1m0s exit")
		close(stuck)
	})
	synctest.Test(t, func(t *testing.T) {
		r := newEndingRig(t)
		stuck := make(chan struct{})
		go r.LongPhase("long", time.Minute, func() { <-stuck })
		time.Sleep(time.Hour)
		r.want(t, "1m0s trace: quitting hangs in: long", "1m0s exit")
		close(stuck)
	})
}

// A disk that hangs can't hold up the exit.
func TestATraceThatHangs(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		stuck := make(chan struct{})
		ended := make(chan time.Time, 1)
		start := time.Now()
		e := NewEnding(10*time.Second, func(string) { <-stuck }, func(bool) { ended <- time.Now() })
		e.Begin()
		if got := (<-ended).Sub(start); got != 10*time.Second+traceLimit {
			t.Errorf("ended after %v", got)
		}
		close(stuck)
	})
}

func TestTheSecondSIGTERMEndsAtOnce(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newEndingRig(t)
		term := make(chan os.Signal)
		go r.Signals(term, func() { r.note("quit") })
		r.want(t)
		term <- syscall.SIGTERM
		r.want(t, "0s quit")
		stuck := make(chan struct{})
		go r.LongPhase("Local WorkFort", time.Minute, func() { <-stuck })
		time.Sleep(3 * time.Second)
		term <- syscall.SIGTERM
		r.want(t, "0s quit", "3s trace: second SIGTERM while quitting, in: Local WorkFort", "3s exit forced")
		time.Sleep(time.Hour) // and once
		r.want(t, "0s quit", "3s trace: second SIGTERM while quitting, in: Local WorkFort", "3s exit forced")
		close(stuck)
	})
}

func TestNoEndingOnlyRunsThePhases(t *testing.T) {
	var e *Ending
	ran := 0
	e.Begin()
	e.Phase("a", func() { ran++ })
	e.LongPhase("b", time.Second, func() { ran++ })
	e.End()
	if ran != 2 {
		t.Error(ran)
	}
}

func TestTracesShowAllGoroutines(t *testing.T) {
	ready := make(chan struct{})
	go bystander(ready)
	<-ready
	dir := t.TempDir()
	l, err := OpenLog(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	l.Trace("it hangs")
	if err := TraceCrash(dir, "it hangs"); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{logStem, crashStem} {
		data, _ := os.ReadFile(filepath.Join(dir, name+".log"))
		for _, want := range []string{"it hangs", "desktop.bystander", "TestTracesShowAllGoroutines"} {
			if !bytes.Contains(data, []byte(want)) {
				t.Errorf("%s: no %q in %s", name, want, data)
			}
		}
	}
	if TraceCrash(filepath.Join(dir, "none"), "") == nil {
		t.Error("no error without a directory")
	}
}

// syncBuffer is a log that a test reads meanwhile.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func TestHeartbeat(t *testing.T) {
	var logged syncBuffer
	before := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logged, nil)))
	defer slog.SetDefault(before)
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		var mu sync.Mutex
		asked, traces := 0, 0
		delay, held := time.Duration(0), false
		set := func(d time.Duration, h bool) { mu.Lock(); delay, held = d, h; mu.Unlock() }
		count := func() (int, int) { synctest.Wait(); mu.Lock(); defer mu.Unlock(); return asked, traces }
		done := make(chan struct{})
		go func() {
			defer close(done)
			Heartbeat(ctx, "page", func(sent, answered func()) {
				mu.Lock()
				defer mu.Unlock()
				asked++
				if held {
					return // it waits for the main thread, whose own heartbeat tells
				}
				sent()
				time.AfterFunc(delay, answered)
			}, func(string) { mu.Lock(); traces++; mu.Unlock() })
		}()
		set(beatLimit-time.Second, false) // slow, but alive
		time.Sleep(5 * time.Minute)
		if a, n := count(); a < 10 || n != 0 || logged.String() != "" {
			t.Error(a, n, logged.String())
		}
		set(26*time.Minute, false)
		time.Sleep(time.Minute)
		if _, n := count(); n != 1 || !strings.Contains(logged.String(), `"no sign of life" part=page for=10s`) {
			t.Error(n, logged.String())
		}
		set(15*time.Second, false) // then again and again, which fills no log with stacks
		time.Sleep(27 * time.Minute)
		if _, n := count(); n != 2 || !strings.Contains(logged.String(), "after=26m0s") || !strings.Contains(logged.String(), "after=15s") {
			t.Error(n, logged.String())
		}
		set(0, true)
		time.Sleep(time.Minute)
		_, before := count()
		time.Sleep(time.Hour)
		if _, n := count(); n != before {
			t.Error("a question that isn't on its way counts")
		}
		cancel()
		<-done
	})
}
