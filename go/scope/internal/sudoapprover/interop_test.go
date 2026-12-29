// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// The wrapper as a program of its own, with a running service, and a service on the state
// that the one before it left.

// host is a running service. Each account has its socket in the folder sockets.
type host struct {
	m       *machine
	sockets string
	stop    func()
}

func (m *machine) serve() *host {
	m.t.Helper()
	m.restart()
	h := &host{m: m, sockets: tempDir(m.t)}
	service := m.service
	var listeners []net.Listener
	for name, uid := range map[string]uint32{"ann": ann, "bot": bot, "guest": guest} {
		l, err := net.Listen("unix", filepath.Join(h.sockets, name))
		check(m.t, err)
		listeners = append(listeners, l)
		go func() {
			for {
				c, err := l.Accept()
				if err != nil {
					return
				}
				go service.ServeConn(uid, c)
			}
		}()
	}
	h.stop = func() {
		for _, l := range listeners {
			l.Close()
		}
	}
	m.t.Cleanup(h.stop)
	return h
}

func (h *host) connect(name string) *client {
	h.m.t.Helper()
	c, err := net.Dial("unix", filepath.Join(h.sockets, name))
	check(h.m.t, err)
	h.m.t.Cleanup(func() { c.Close() })
	return &client{h.m.t, c, bufio.NewReader(c)}
}

// wrapper runs the wrapper as bot, in /.
func (h *host) wrapper(args ...string) (out, errs string, code int) {
	h.m.t.Helper()
	args = append([]string{"--socket", filepath.Join(h.sockets, "bot")}, args...)
	self, err := os.Executable()
	check(h.m.t, err)
	c := exec.Command(self, args...)
	c.Env = append(os.Environ(), "SUDO_APPROVER_TEST_CLIENT=1", "GORACE=atexit_sleep_ms=0")
	c.Dir = "/"
	var stdout, stderr bytes.Buffer
	c.Stdout, c.Stderr = &stdout, &stderr
	err = c.Run()
	var exit *exec.ExitError
	if err != nil && !errors.As(err, &exit) {
		h.m.t.Fatal(err)
	}
	return stdout.String(), stderr.String(), c.ProcessState.ExitCode()
}

func TestWrapperAndService(t *testing.T) {
	m := newMachine(t)
	m.askJob(preview, m.apply())
	h := m.serve()
	run := func(step string, want int, args ...string) string {
		t.Helper()
		out, errs, code := h.wrapper(args...)
		if code != want {
			t.Fatalf("%s: exit code %d, want %d: %s%s", step, code, want, out, errs)
		}
		return strings.TrimSpace(out)
	}
	admin := h.connect("ann")
	script := m.write("script", "#!/bin/sh\necho \"$1 $RUN_AS\"; echo err >&2; exit 3\n", 0o644)
	id := run("submit a script", 0, "--script", script, "a b")
	if again := run("submit it again", 0, "--script", script, "a b"); again != id {
		t.Errorf("another request: %s", again)
	}
	run("status", 0, "--status", id)
	run("output too early", 75, "--output", id)
	r := admin.expect("request")
	if r["id"] != id || r["script"] != m.read("script") || r["requester"] != "bot" {
		t.Fatal(r)
	}
	admin.answer(id, "approve")
	admin.expect("resolved")
	if out := run("wait", 3, "--wait", id); out != "a b root" {
		t.Errorf("%q", out)
	}
	run("status at the end", 0, "--status", id)

	id = run("a second request", 0, "/bin/echo", "é\u202e")
	admin.expect("request")
	admin.answer(id, "deny")
	admin.expect("resolved")
	run("denied", 125, "--wait", id)
	id = run("a third request", 0, "/bin/true")
	admin.expect("request")
	run("cancel", 0, "--cancel", id)
	run("cancelled", 125, "--output", id)
	run("cancel twice", 2, "--cancel", id)
	run("unknown request", 2, "--status", "nope")
	if _, errs, code := h.wrapper("./nope"); code != 2 || !strings.Contains(errs, ": /./nope: ") || !strings.HasSuffix(errs, " (invalid)\n") {
		t.Errorf("relative program: %d %q", code, errs)
	}

	run("jobs", 0, "--jobs")
	run("bad input", 2, "--start-job", "up", "stack=nope")
	id = run("start a job", 0, "--notify-agent", "agt_1", "--start-job", "up", "stack=ca")
	for m := admin.read(); m["type"] != "request"; m = admin.read() {
		if m["type"] != "resolved" {
			t.Fatal(m)
		}
	}
	admin.answer(id, "approve")
	admin.expect("resolved")
	if out := run("wait for the job", 0, "--wait", id); out != "done" {
		t.Errorf("%q", out)
	}
	if f := admin.expect("finished"); f["id"] != id || f["notify_agent_id"] != "agt_1" {
		t.Fatal(f)
	}
	out, _, _ := h.wrapper("--job-runs")
	if !strings.Contains(out, id+"  up  bot  exit code 0  stack=\"ca\"\n") {
		t.Errorf("%q", out)
	}
}

// TestStateAcrossServices: each service goes on with what the one before left on disk.
func TestStateAcrossServices(t *testing.T) {
	m := newMachine(t)
	m.askJob(preview, m.apply())
	h := m.serve()
	admin, agent := h.connect("ann"), h.connect("bot")
	key := admin.readAny()
	if key["type"] != "device_key" {
		t.Fatal(key)
	}
	// The first one answers one, and leaves a request with a script, a prepared job, a
	// denial and a job that is off. The folder hash and the plan are checked by the second.
	done := agent.submit("/bin/echo", "first")
	admin.expect("request")
	admin.answer(done, "approve")
	admin.expect("resolved")
	agent.wait(done)
	script := agent.submitWith(object{"script": "#!/bin/sh\necho \"copy $1\"\n", "argv": []string{"x"}, "notify_agent_id": "agt_2"})
	before := admin.expect("request")
	job := agent.asked()
	beforeJob := admin.expect("request")
	h.stop()

	h = m.serve()
	admin, agent = h.connect("ann"), h.connect("bot")
	if now := admin.readAny(); fmt.Sprint(now) != fmt.Sprint(key) {
		t.Errorf("another key: %v, before %v", now, key)
	}
	if now := admin.expect("request"); fmt.Sprint(now) != fmt.Sprint(before) {
		t.Errorf("the request changed: %v, before %v", now, before)
	}
	if now := admin.expect("request"); fmt.Sprint(now) != fmt.Sprint(beforeJob) {
		t.Errorf("the job's request changed: %v, before %v", now, beforeJob)
	}
	if out := agent.output(done); out != "first\n" || agent.state(done) != "completed" {
		t.Errorf("%q", out)
	}
	if r := agent.up(); r["code"] != "already_running" {
		t.Errorf("the job isn't busy: %v", r)
	}
	admin.answer(script, "approve")
	admin.expect("resolved")
	if end := agent.wait(script); end["exit_code"] != 0.0 {
		t.Errorf("%v", end)
	}
	if out := agent.output(script); out != "copy x\n" {
		t.Errorf("%q", out)
	}
	admin.expect("finished")
	admin.answer(job, "approve")
	admin.expect("resolved")
	if end := agent.wait(job); end["state"] != "completed" || end["exit_code"] != 0.0 {
		t.Errorf("%v", end)
	}
	if got := m.read("applied"); got != "root ca preview would change ca\n" {
		t.Errorf("%q", got)
	}
	h.stop()

	// And back: nothing runs twice, and the ends are read.
	h = m.serve()
	agent = h.connect("bot")
	for _, id := range []string{done, script, job} {
		if s := agent.state(id); s != "completed" {
			t.Errorf("%s is %s", id, s)
		}
	}
}
