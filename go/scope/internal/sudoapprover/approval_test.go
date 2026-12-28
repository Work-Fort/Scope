// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
)

// The service over its socket protocol, with made-up accounts and a stand-in for sudo, so
// that this runs without root.

// same fails unless the field of a message has this value. nil: it isn't there, or null.
func same(t *testing.T, message object, field string, want any) {
	t.Helper()
	if n, ok := want.(int); ok {
		want = float64(n)
	}
	if got := message[field]; !reflect.DeepEqual(got, want) {
		t.Fatalf("%s is %v, want %v, in %v", field, got, want, message)
	}
}

// says fails unless the field is a text with this in it.
func says(t *testing.T, message object, field, part string) {
	t.Helper()
	if text, _ := message[field].(string); !strings.Contains(text, part) {
		t.Fatalf("%s has no %q in %v", field, part, message)
	}
}

func isText(t *testing.T, message object, field string) {
	t.Helper()
	if text, _ := message[field].(string); text == "" {
		t.Fatalf("%s is no text in %v", field, message)
	}
}

func equal(t *testing.T, got, want any) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func (c *client) closed() {
	c.t.Helper()
	if m := c.read(); m != nil {
		c.t.Fatalf("not closed, but got %v", m)
	}
}

func (m *machine) lines(name string) int { return strings.Count(m.read(name), "\n") }

func TestApproveRunsTheCommandAndKeepsItsOutput(t *testing.T) {
	t.Setenv("EVIL", "evil") // Not passed on.
	m := newMachine(t)
	program := m.program("tool", `pwd; echo "$1"; echo "${EVIL-clean}"; test -t 0 || echo no tty; exit 7`)
	admin, agent := m.connect(ann), m.connect(bot)
	id := agent.submit(program, "a b")
	request := admin.expect("request")
	for field, want := range (object{"id": id, "host": "pc", "requester": "bot", "executable": program,
		"argv": []any{program, "a b"}, "cwd": "/", "expires_at": nil, "script": nil}) {
		same(t, request, field, want)
	}
	isText(t, request, "created_at")
	admin.answer(id, "approve")
	resolved := admin.expect("resolved")
	same(t, resolved, "outcome", "approved")
	same(t, resolved, "resolved_by", "ann")
	status := agent.wait(id)
	same(t, status, "state", "completed")
	same(t, status, "exit_code", 7)
	equal(t, agent.output(id), "/\na b\nclean\nno tty\n")
	// Without an agent to notify, there is no finished.
	admin.silent()
}

func TestDenyAndLateAnswersRunNothing(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	program := m.program("tool", "touch "+m.path("ran"))
	admin, agent := m.connect(ann), m.connect(bot)
	id := agent.submit(program)
	admin.expect("request")
	admin.answer(id, "deny")
	same(t, admin.expect("resolved"), "outcome", "denied")
	admin.answer(id, "approve")
	no := admin.expect("error")
	same(t, no, "code", "not_open")
	same(t, no, "id", id)
	status := agent.wait(id)
	same(t, status, "state", "denied")
	same(t, status, "answered_by", "ann")
	equal(t, exists(m.path("ran")), false)
}

func TestTwoAdminsAtOnceRunItOnce(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	program := m.program("tool", "echo x >> "+m.path("count"))
	agent := m.connect(bot)
	for round := 1; round <= 10; round++ {
		one, two := m.connect(ann), m.connect(ben)
		id := agent.submit(program, strconv.Itoa(round))
		one.expect("request")
		two.expect("request")
		one.answer(id, "approve")
		two.answer(id, "approve")
		// Both hear of the result; only the loser gets an error too.
		first, second := one.expect("resolved"), two.expect("resolved")
		same(t, second, "resolved_by", first["resolved_by"])
		loser := one
		if first["resolved_by"] == "ann" {
			loser = two
		}
		same(t, loser.expect("error"), "code", "not_open")
		same(t, agent.wait(id), "state", "completed")
		equal(t, m.lines("count"), round)
	}
}

func TestOnlyExactlyApproveApproves(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	admin, agent := m.connect(ann), m.connect(bot)
	id := agent.submit("true")
	admin.expect("request")
	for _, decision := range []string{"", "Approve", "approve ", "approved", "yes"} {
		admin.answer(id, decision)
		same(t, admin.expect("error"), "code", "invalid_decision")
	}
	for _, raw := range []string{
		"nonsense\n",
		fmt.Sprintf(`{"type":"answer","id":"%s","decision":true}`+"\n", id),
		fmt.Sprintf(`{"type":"answer","id":"%s","decision":"approve"`+"\n", id),
	} {
		admin.sendRaw(raw)
		same(t, admin.expect("error"), "code", "invalid")
	}
	admin.send(object{"type": "approve", "id": id})
	same(t, admin.expect("error"), "code", "unknown_type")
	admin.answer("0000", "approve")
	same(t, admin.expect("error"), "code", "not_found")
	equal(t, agent.state(id), "open")
}

func TestPeopleWhoAreNotAdminsSeeAndDoNothing(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	visitor, agent, other := m.connect(guest), m.connect(bot), m.connect(bot2)
	id := agent.submit("echo", "secret")
	visitor.silent()
	visitor.answer(id, "approve")
	same(t, visitor.expect("error"), "code", "invalid")
	same(t, visitor.ask(object{"type": "submit", "argv": []string{"true"}, "cwd": "/"}), "code", "not_allowed")
	// The requester can't approve either.
	agent.answer(id, "approve")
	same(t, agent.expect("error"), "code", "invalid")
	m.connect(ann).answer(id, "approve")
	same(t, agent.wait(id), "state", "completed")
	equal(t, agent.output(id), "secret\n")
	for _, c := range []*client{visitor, other} {
		same(t, c.ask(object{"type": "output", "id": id, "stream": "stdout", "offset": 0}), "code", "not_found")
		same(t, c.wait(id), "code", "not_found")
		same(t, c.ask(object{"type": "cancel", "id": id}), "code", "not_found")
	}
}

func TestAnAdminRemovedWhileConnectedCannotAnswer(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	one, two, agent := m.connect(ann), m.connect(ben), m.connect(bot)
	id := agent.submit("true")
	one.expect("request")
	two.expect("request")
	m.accounts.set(ann, "ann", "ann")
	one.answer(id, "approve")
	same(t, one.expect("error"), "code", "not_admin")
	one.closed()
	equal(t, agent.state(id), "open")
	// Removed without answering: hears nothing more.
	m.accounts.set(ben, "ben", "ben")
	agent.submit("true", "2")
	two.closed()
}

func TestRequestsFromAdminsAndRootAreRefused(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	submit := object{"type": "submit", "argv": []string{"true"}, "cwd": "/"}
	same(t, m.connect(ann).ask(submit), "code", "requester_is_admin")
	same(t, m.connect(0).ask(submit), "code", "requester_is_admin")
	m.accounts.set(bot, "bot", "bot", "docker")
	refused := m.connect(bot).ask(submit)
	same(t, refused, "code", "not_allowed")
	says(t, refused, "message", "docker")
}

func TestARequesterWhoBecameAnAdminIsNotRun(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	admin, agent := m.connect(ann), m.connect(bot)
	id := agent.submit("true")
	admin.expect("request")
	m.accounts.set(bot, "bot", "bot", "wheel")
	admin.answer(id, "approve")
	status := agent.wait(id)
	same(t, status, "state", "not_run")
	says(t, status, "reason", "admin")
}

func TestARequestWaitsForAnAdminAcrossRestarts(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	id := m.connect(bot).submit("echo", "later")
	withdrawn := m.connect(bot).submit("true")
	m.connect(bot).ask(object{"type": "cancel", "id": withdrawn})
	// The wrapper is gone, the service restarts, and nobody was connected.
	m.restart()
	m.service.tick()
	admin := m.connect(ann)
	same(t, admin.expect("request"), "id", id)
	admin.silent()
	admin.answer(id, "approve")
	admin.expect("resolved")
	same(t, m.connect(bot).wait(id), "state", "completed")
	m.restart()
	agent := m.connect(bot)
	equal(t, agent.state(id), "completed")
	equal(t, agent.output(id), "later\n")
	m.connect(ann).silent()
}

func TestACrashDuringApprovalNeverRunsItAgain(t *testing.T) {
	t.Parallel()
	for phase, state := range map[string]string{"approved": "not_run", "started": "completed"} {
		m := newMachine(t)
		program := m.program("tool", "touch "+m.path("ran"))
		id := m.connect(bot).submitWith(object{"argv": []string{program}, "notify_agent_id": "a1"})
		// What a crash at this point leaves on disk.
		m.set(id, "phase", phase)
		m.restart()
		status := m.connect(bot).wait(id)
		same(t, status, "state", state)
		same(t, status, "exit_code", nil)
		isText(t, status, "reason")
		admin := m.connect(ann)
		finished := admin.expect("finished")
		same(t, finished, "result", state)
		same(t, finished, "exit_code", nil)
		admin.answer(id, "approve")
		same(t, admin.expect("error"), "code", "not_open")
		equal(t, exists(m.path("ran")), false)
	}
}

func TestItIsStoredAsUsedBeforeItRuns(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	admin, agent := m.connect(ann), m.connect(bot)
	// The command reads its own request file.
	program := m.program("tool", `grep -h '"phase"' "$1"/*/request.json`)
	id := agent.submit(program, m.path("state/requests"))
	admin.expect("request")
	admin.answer(id, "approve")
	agent.wait(id)
	if out := agent.output(id); !strings.Contains(out, "started") {
		t.Fatal(out)
	}
}

func TestAnApprovalThatCannotBeStoredRunsNothing(t *testing.T) {
	t.Parallel()
	if me() == 0 {
		t.Skip("root can write anywhere")
	}
	m := newMachine(t)
	program := m.program("tool", "touch "+m.path("ran"))
	admin, agent := m.connect(ann), m.connect(bot)
	id := agent.submit(program)
	admin.expect("request")
	dir := filepath.Dir(m.record(id))
	check(t, os.Chmod(dir, 0o500))
	admin.answer(id, "approve")
	no := admin.expect("error")
	check(t, os.Chmod(dir, 0o700))
	same(t, no, "code", "internal")
	equal(t, agent.state(id), "open")
	equal(t, exists(m.path("ran")), false)
}

func TestAChangedProgramIsNotRun(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	program := m.program("tool", "true")
	admin, agent := m.connect(ann), m.connect(bot)
	id := agent.submitWith(object{"argv": []string{program}, "notify_agent_id": "a1"})
	admin.expect("request")
	m.program("tool", "echo changed")
	admin.answer(id, "approve")
	same(t, admin.expect("resolved"), "outcome", "approved")
	finished := admin.expect("finished")
	same(t, finished, "result", "not_run")
	same(t, finished, "exit_code", nil)
	status := agent.wait(id)
	same(t, status, "state", "not_run")
	says(t, status, "reason", "program")
	equal(t, agent.output(id), "")
}

func TestAChangedFolderIsNotRun(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	cwd := m.path("work")
	check(t, os.Mkdir(cwd, 0o755))
	admin, agent := m.connect(ann), m.connect(bot)
	id := agent.submitWith(object{"argv": []string{"true"}, "cwd": cwd})
	admin.expect("request")
	check(t, os.Rename(cwd, m.path("old")))
	check(t, os.Mkdir(cwd, 0o755))
	admin.answer(id, "approve")
	status := agent.wait(id)
	same(t, status, "state", "not_run")
	says(t, status, "reason", "folder")
}

func TestAScriptRunsFromTheCopyThatWasShown(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	admin, agent := m.connect(ann), m.connect(bot)
	script := "#!/usr/bin/env sh\necho \"ran $1\"\n"
	id := agent.submitWith(object{"argv": []string{"x"}, "script": script})
	request := admin.expect("request")
	same(t, request, "script", script)
	if request["inline_approve"] == true {
		t.Fatal("a script needs the Review window")
	}
	copied := request["argv"].([]any)[1].(string)
	if !strings.HasPrefix(copied, m.path("state")) {
		t.Fatal(copied)
	}
	info, err := os.Stat(copied)
	check(t, err)
	equal(t, info.Mode().Perm(), os.FileMode(0o400))
	admin.answer(id, "approve")
	same(t, agent.wait(id), "exit_code", 0)
	equal(t, agent.output(id), "ran x\n")

	// A copy that changed after all is not run.
	id = agent.submitWith(object{"argv": []string{"y"}, "script": script})
	admin.expect("resolved")
	copied = admin.expect("request")["argv"].([]any)[1].(string)
	check(t, os.Chmod(copied, 0o600))
	check(t, os.WriteFile(copied, []byte("#!/bin/sh\necho other\n"), 0o600))
	admin.answer(id, "approve")
	same(t, agent.wait(id), "state", "not_run")
	equal(t, agent.output(id), "")
}

func TestTextThatIsNotUTF8IsRefused(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	agent := m.connect(bot)
	for _, raw := range []string{
		"{\"type\":\"submit\",\"cwd\":\"/\",\"argv\":[\"true\",\"\xff\"]}\n",
		"{\"type\":\"submit\",\"cwd\":\"/\",\"argv\":[],\"script\":\"#!/bin/sh\\n\xff\"}\n",
		"{\"type\":\"submit\",\"cwd\":\"/\",\"argv\":[\"true\",\"\\ud800\"]}\n",
	} {
		agent.sendRaw(raw)
		same(t, agent.expect("error"), "code", "invalid")
	}
	m.connect(ann).silent()
}

func TestRequestsExpireOnlyWhenConfigured(t *testing.T) {
	t.Parallel()
	m := machineWith(t, "expires_after_seconds = 1", time.Minute)
	admin, agent := m.connect(ann), m.connect(bot)
	id := agent.submitWith(object{"argv": []string{"true"}, "notify_agent_id": "a1"})
	isText(t, admin.expect("request"), "expires_at")
	time.Sleep(1100 * time.Millisecond)
	admin.answer(id, "approve")
	resolved := admin.expect("resolved")
	same(t, resolved, "outcome", "expired")
	same(t, resolved, "resolved_by", nil)
	same(t, admin.expect("finished"), "result", "expired")
	same(t, admin.expect("error"), "code", "not_open")
	equal(t, agent.state(id), "expired")
	// One that expires while the service is off isn't shown again.
	id = agent.submit("true")
	time.Sleep(1100 * time.Millisecond)
	m.restart()
	m.connect(ben).expect("finished")
	equal(t, m.connect(bot).state(id), "expired")
}

func TestAWithdrawnRequestClosesEverywhereWithoutFinished(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	admin, agent := m.connect(ann), m.connect(bot)
	id := agent.submitWith(object{"argv": []string{"true"}, "notify_agent_id": "a1"})
	admin.expect("request")
	cancel := object{"type": "cancel", "id": id}
	same(t, agent.ask(cancel), "state", "cancelled")
	same(t, admin.expect("resolved"), "outcome", "cancelled")
	admin.answer(id, "approve")
	same(t, admin.expect("error"), "code", "not_open")
	same(t, agent.ask(cancel), "code", "not_open")
	admin.silent()
}

func TestOpenRequestsAreLimitedAndIdenticalOnesShared(t *testing.T) {
	t.Parallel()
	m := machineWith(t, "max_open_requests = 2", time.Minute)
	agent := m.connect(bot)
	submit := func(n string) object { return object{"type": "submit", "argv": []string{"true", n}, "cwd": "/"} }
	one, two := agent.submit("true", "1"), agent.submit("true", "2")
	again := agent.ask(submit("1"))
	same(t, again, "id", one)
	same(t, again, "existing", true)
	same(t, agent.ask(submit("3")), "code", "too_many_open")
	// Another account has its own limit, and its own requests.
	if m.connect(bot2).submit("true", "1") == one {
		t.Fatal("shared with another account")
	}
	agent.ask(object{"type": "cancel", "id": two})
	same(t, agent.ask(submit("3")), "type", "submitted")
	// Only an open request is shared.
	agent.ask(object{"type": "cancel", "id": one})
	if agent.submit("true", "1") == one {
		t.Fatal("a withdrawn request is shared")
	}
}

func TestNewRequestsAreLimitedOverTime(t *testing.T) {
	t.Parallel()
	m := machineWith(t, "max_requests_per_window = 3\nrequest_window_seconds = 3", time.Minute)
	admin, agent := m.connect(ann), m.connect(bot)
	submit := func(n string) object { return object{"type": "submit", "argv": []string{"true", n}, "cwd": "/"} }
	// A withdrawn, a denied and an open one.
	agent.ask(object{"type": "cancel", "id": agent.submit("true", "1")})
	id := agent.submit("true", "2")
	admin.answer(id, "deny")
	same(t, agent.wait(id), "state", "denied")
	open := agent.submit("true", "3")
	same(t, agent.ask(submit("4")), "code", "too_many_requests")
	// An identical one is no new request, and others have their own limit.
	same(t, agent.ask(submit("3")), "id", open)
	m.connect(bot2).submit("true", "4")
	// A restart doesn't reset it, time does.
	m.restart()
	agent = m.connect(bot)
	same(t, agent.ask(submit("4")), "code", "too_many_requests")
	time.Sleep(3100 * time.Millisecond)
	agent.submit("true", "4")
}

func TestWithdrawnRequestsDoNotPushOutWhatRan(t *testing.T) {
	t.Parallel()
	m := machineWith(t, "max_requests_per_window = 1000", time.Minute)
	admin, agent := m.connect(ann), m.connect(bot)
	ran := agent.submitWith(object{"argv": []string{}, "script": "#!/bin/sh\necho ran\n"})
	admin.expect("request")
	admin.answer(ran, "approve")
	same(t, agent.wait(ran), "state", "completed")
	admin.c.Close()
	var withdrawn []string
	for n := range 102 {
		id := agent.submit("true", strconv.Itoa(n))
		agent.ask(object{"type": "cancel", "id": id})
		withdrawn = append(withdrawn, id)
	}
	// Requests within the window stay, because they count for the limit.
	equal(t, agent.state(withdrawn[0]), "cancelled")
	for _, id := range append(withdrawn, ran) {
		m.age(id)
	}
	m.restart()
	agent = m.connect(bot)
	agent.submit("true", "last")
	equal(t, agent.state(withdrawn[0]), "none")
	equal(t, agent.state(withdrawn[1]), "none")
	equal(t, agent.state(withdrawn[2]), "cancelled")
	equal(t, agent.output(ran), "ran\n")
	if script := m.read("state/requests/" + ran + "/script"); !strings.Contains(script, "echo ran") {
		t.Fatal(script)
	}
}

func TestTheLargestScriptIsShownInFull(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	admin, agent := m.connect(ann), m.connect(bot)
	// JSON writes each of these characters as six.
	start := "#!/bin/sh\nexit 0\n"
	script := start + strings.Repeat("\x01", 1024*1024-len(start))
	id := agent.submitWith(object{"argv": []string{}, "script": script})
	request := admin.expect("request")
	same(t, request, "id", id)
	if request["script"] != script {
		t.Fatal("the script is cut or changed")
	}
	refused := agent.ask(object{"type": "submit", "argv": []string{}, "cwd": "/", "script": script + "#"})
	same(t, refused, "code", "invalid")
	says(t, refused, "message", "split")
}

func TestInlineApprovalIsForShortPlainCommands(t *testing.T) {
	t.Parallel()
	m := machineWith(t, "inline_approve_max_length = 40", time.Minute)
	admin, agent := m.connect(ann), m.connect(bot)
	for _, c := range []struct {
		inline bool
		argv   []string
	}{
		{true, []string{"true", "short"}},
		{false, []string{"true", "0123456789012345678901234567890123456789"}},
		{false, []string{"true", "a\nb"}},
		{false, []string{"sh", "-c", "true"}},
	} {
		id := agent.submit(c.argv...)
		request := admin.expect("request")
		if (request["inline_approve"] == true) != c.inline {
			t.Fatal(request)
		}
		admin.answer(id, "deny")
		admin.expect("resolved")
	}
}

func TestFinishedIsRepeatedUntilConfirmed(t *testing.T) {
	t.Parallel()
	m := machineWith(t, "", 50*time.Millisecond)
	one, two, agent := m.connect(ann), m.connect(ben), m.connect(bot)
	program := m.program("tool", "sleep 0.6; exit 3")
	id := agent.submitWith(object{"argv": []string{program}, "notify_agent_id": "a1"})
	same(t, one.expect("request"), "notify_agent_id", "a1")
	two.expect("request")
	two.answer(id, "approve")
	one.expect("resolved")
	two.expect("resolved")
	// Not at the click, but once the command has ended.
	two.silent()
	finished := two.expect("finished")
	same(t, finished, "notify_agent_id", "a1")
	same(t, finished, "result", "completed")
	same(t, finished, "exit_code", 3)
	one.silent()
	time.Sleep(60 * time.Millisecond)
	m.service.tick()
	equal(t, two.expect("finished"), finished)

	// The one who answered is gone, and the service restarted: anyone gets it.
	two.c.Close()
	one.c.Close()
	m.restart()
	one = m.connect(ann)
	equal(t, one.expect("finished"), finished)
	one.send(object{"type": "finished_ack", "id": id})
	one.silent()
	time.Sleep(60 * time.Millisecond)
	m.service.tick()
	one.silent()
	m.restart()
	m.connect(ann).silent()
}

func TestADeniedRequestIsFinishedToo(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	admin, agent := m.connect(ann), m.connect(bot)
	id := agent.submitWith(object{"argv": []string{"true"}, "notify_agent_id": "a1"})
	admin.expect("request")
	admin.send(object{"type": "finished_ack", "id": id})
	same(t, admin.expect("error"), "code", "not_finished")
	admin.answer(id, "deny")
	admin.expect("resolved")
	same(t, admin.expect("finished"), "result", "denied")
}

func TestADamagedRequestIsLeftOut(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	good, bad := m.connect(bot).submit("true", "1"), m.connect(bot).submit("true", "2")
	check(t, os.WriteFile(m.record(bad), []byte("{"), 0o600))
	m.restart()
	admin := m.connect(ann)
	same(t, admin.expect("request"), "id", good)
	admin.answer(bad, "approve")
	same(t, admin.expect("error"), "code", "not_found")
}
