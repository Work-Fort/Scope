// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"encoding/base64"
	"testing"
	"time"
)

// What WorkFort is told of approved requests.

func (c *client) runOutput(id, stream string, offset int) object {
	c.t.Helper()
	return c.ask(object{"type": "run_output", "id": id, "stream": stream, "offset": offset})
}

func text(t *testing.T, part object) string {
	t.Helper()
	data, _ := part["data"].(string)
	b, err := base64.StdEncoding.DecodeString(data)
	check(t, err)
	return string(b)
}

func TestTheAdminWhoApprovedItFollowsTheRun(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	admin, other, agent := m.connect(ann), m.connect(ben), m.connect(bot)
	for _, c := range []*client{admin, other} {
		c.send(object{"type": "runs"})
	}
	program := m.program("tool", "echo one; echo oops >&2; while ! [ -e "+m.path("go")+" ]; do sleep 0.02; done; echo two; exit 3")
	id := agent.submit(program) // Without an agent to wake.
	admin.expect("request")
	other.expect("request")
	admin.answer(id, "approve")
	run := admin.expect("run") // Before the request is gone.
	wantFields(t, run, object{"id": id, "host": "pc", "requester": "bot", "state": "running", "ended_at": nil, "result_read": false})
	isText(t, run, "approved_at")
	admin.expect("resolved")
	isText(t, admin.expect("run"), "started_at")

	var part object
	for end := time.Now().Add(5 * time.Second); text(t, admin.runOutput(id, "stderr", 0)) != "oops\n"; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("no output while it runs")
		}
	}
	part = admin.runOutput(id, "stdout", 0)
	equal(t, text(t, part), "one\n")
	same(t, part, "size", 4)
	same(t, agent.ask(object{"type": "status", "id": id}), "state", "running")
	admin.silent() // That was no result.
	m.write("go", "", 0o644)
	wantFields(t, admin.expect("run"), object{"state": "completed", "exit_code": 3.0, "timed_out": false, "result_read": false})
	equal(t, text(t, admin.runOutput(id, "stdout", 4)), "two\n")
	equal(t, text(t, admin.runOutput(id, "stdout", 8)), "")

	// Only once the agent has asked for it.
	agent.wait(id)
	same(t, admin.expect("run"), "result_read", true)
	agent.wait(id)
	admin.silent()

	// Nobody else: not the other admin, and not another account.
	other.expect("resolved")
	other.silent()
	no := other.runOutput(id, "stdout", 0)
	isText(t, no, "error")
	same(t, no, "data", nil)
	same(t, m.connect(bot2).runOutput(id, "stdout", 0), "type", "error")
	same(t, admin.runOutput(id, "../request.json", 0), "code", "invalid")

	// After a restart too, to whoever asks for it.
	m.restart()
	admin = m.connect(ann)
	admin.silent()
	admin.send(object{"type": "runs"})
	wantFields(t, admin.expect("run"), object{"id": id, "state": "completed", "exit_code": 3.0, "result_read": true})
	admin.silent()
	m.set(id, "answered_at", "2026-01-01T00:00:00Z")
	m.restart()
	admin = m.connect(ann)
	admin.send(object{"type": "runs"})
	admin.silent()
}

func TestARunThatDidNotStartSaysWhy(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	admin, agent := m.connect(ann), m.connect(bot)
	admin.send(object{"type": "runs"})
	program := m.program("tool", "true")
	denied := agent.submit(program, "no")
	admin.expect("request")
	admin.answer(denied, "deny")
	admin.expect("resolved")
	agent.wait(denied)
	admin.silent() // What was denied is no run.
	id := agent.submit(program)
	admin.expect("request")
	m.program("tool", "echo other")
	admin.answer(id, "approve")
	admin.expect("run")
	admin.expect("resolved")
	run := admin.expect("run")
	wantFields(t, run, object{"state": "not_run", "started_at": nil, "exit_code": nil})
	isText(t, run, "reason")
	equal(t, text(t, admin.runOutput(id, "stdout", 0)), "")
}

func TestAJobThatRanOutOfTimeIsToldApart(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	m.askJob(preview, "echo begun; sleep 30")
	m.editJob("timeout_seconds = 30\nask", "timeout_seconds = 1\nask")
	admin, agent := m.connect(ann), m.connect(bot)
	admin.send(object{"type": "runs"})
	id := agent.asked()
	admin.expect("request")
	admin.answer(id, "approve")
	admin.expect("run")
	admin.expect("resolved")
	admin.expect("run")
	agent.wait(id)
	// That the agent has it and that the request has ended come in either order.
	run := admin.expect("run")
	if run["state"] == "running" || run["result_read"] == false {
		run = admin.expect("run")
	}
	wantFields(t, run, object{"state": "completed", "timed_out": true, "exit_code": nil, "result_read": true})
	equal(t, text(t, admin.runOutput(id, "stdout", 0)), "begun\n")
}
