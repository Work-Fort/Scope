// SPDX-License-Identifier: Apache-2.0

package sudoapproval

import (
	"fmt"
	"testing"
	"time"
)

func run(id, state string, approved time.Time) *runFrame {
	return &runFrame{ID: id, Requester: "bot", Argv: []string{"/usr/bin/id"}, State: state, ApprovedAt: &approved}
}

func TestTheWindowGoesOnWithWhatWasApproved(t *testing.T) {
	a, now := connected("1", "2", "3"), time.Now()
	a.show(view{kind: viewReview, id: "1", fromList: true})
	a.run(run("1", "running", now))
	if has(a.resolved("1"), closeWindow{}) || a.view.id != "1" {
		t.Fatal("left the run", a.view)
	}
	// One that opens by itself waits for the command, and then gets the window.
	if a.openView(review("2"), false) != nil {
		t.Fatal("took the window from a command that runs")
	}
	a.run(run("1", "completed", now))
	if a.openView(review("2"), false) == nil || a.view.id != "2" {
		t.Fatal("a request can't open any more")
	}
	// Denied, or a service that tells of no runs.
	if !has(a.resolved("2"), closeWindow{}) {
		t.Fatal("still open")
	}
	a.show(view{kind: viewReview, id: "1", fromList: true})
	if a.view.kind != viewReview {
		t.Fatal("a run can't be opened from the list")
	}
	// A connection that was lost brings nothing back, and takes nothing away.
	a.disconnect()
	a.connect()
	if has(a.settle(), closeWindow{}) || len(a.snapshot().Runs) != 1 {
		t.Fatal("the run is gone")
	}
}

func TestRunsInTheList(t *testing.T) {
	a, now := connected(), time.Now()
	a.run(run("old", "completed", now.Add(-26*time.Hour)))
	a.run(run("slow", "running", now.Add(-30*time.Hour)))
	a.run(run("a", "completed", now.Add(-time.Hour)))
	a.run(run("b", "running", now))
	a.run(run("b", "completed", now))
	a.run(run("", "running", now))
	a.run(&runFrame{ID: "no time"})
	var got []string
	for _, r := range a.snapshot().Runs {
		got = append(got, r.ID)
	}
	if fmt.Sprint(got) != "[slow b a]" {
		t.Fatal(got)
	}
	if a.summary().Open != 0 {
		t.Fatal("a run counts as a request that waits")
	}
}

func TestOutputOfARun(t *testing.T) {
	d := newDesktop(t)
	p := d.accept()
	type result struct {
		v   any
		err error
	}
	ask := func(args string) chan result {
		c := make(chan result, 1)
		go func() {
			v, err := d.review("output", args)
			c <- result{v, err}
		}()
		return c
	}
	first := ask(`{"id":"1","stream":"stdout","offset":0}`)
	if m := p.read(); m["type"] != "run_output" || m["id"] != "1" || m["stream"] != "stdout" || m["offset"] != 0.0 {
		t.Fatal(m)
	}
	second := ask(`{"id":"1","stream":"stdout","offset":5}`)
	p.read()
	p.send(`{"type":"run_output","id":"1","stream":"stdout","offset":5,"size":5,"error":"why"}`,
		`{"type":"run_output","id":"1","stream":"stdout","offset":0,"size":5,"data":"aGVsbG8="}`)
	if got := next(t, second); got.err != errOutput {
		t.Fatal(got)
	}
	if got := next(t, first); got.err != nil || string(got.v.(*outputPart).Data) != "hello" || got.v.(*outputPart).Size != 5 {
		t.Fatal(got)
	}
	for _, args := range []string{`{"id":"1"}`, `{"id":"1","stream":"stdout"}`, `{"id":"1","stream":"stdout","offset":-1}`} {
		if _, err := d.review("output", args); err != errArguments {
			t.Errorf("%s: %v", args, err)
		}
	}
	// The main window runs the services' interfaces: none of this is for it.
	if _, err := d.InvokeMain(t.Context(), "sudo_approval_output", nil); err != errReviewOnly {
		t.Error(err)
	}
	lost := ask(`{"id":"1","stream":"stdout","offset":5}`)
	p.read()
	p.Close()
	if got := next(t, lost); got.err != errUnreachable {
		t.Fatal(got)
	}
}
