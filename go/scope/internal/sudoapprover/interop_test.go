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
	"time"
)

// The Go and the Rust approver with each other: every wrapper with every service, and one
// service on the state that the other left. SUDO_APPROVER_RUST is the folder with the Rust
// programs: workfort-sudo-approve, and sudo-approver-testhost of testdata/rusthost, which
// serves the Rust service to the made-up accounts of common_test.go.

func rustPrograms(t *testing.T) string {
	dir := os.Getenv("SUDO_APPROVER_RUST")
	if dir == "" {
		t.Skip("SUDO_APPROVER_RUST is not set")
	}
	return dir
}

// host is a running service. Each account has its socket in the folder sockets.
type host struct {
	m       *machine
	sockets string
	stop    func()
}

func (m *machine) serveGo() *host {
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

func (m *machine) serveRust() *host {
	m.t.Helper()
	h := &host{m: m, sockets: tempDir(m.t)}
	c := exec.Command(filepath.Join(rustPrograms(m.t), "sudo-approver-testhost"), m.path("conf/my.toml"), h.sockets)
	c.Stderr = os.Stderr
	out, err := c.StdoutPipe()
	check(m.t, err)
	check(m.t, c.Start())
	stopped := false
	h.stop = func() {
		if !stopped {
			stopped = true
			_ = c.Process.Kill()
			_ = c.Wait()
		}
	}
	m.t.Cleanup(h.stop)
	ready := make(chan bool, 1)
	go func() {
		lines := bufio.NewScanner(out)
		lines.Buffer(nil, maxLine)
		for lines.Scan() {
			if lines.Text() == "ready" {
				ready <- true
			}
		}
		ready <- false
	}()
	select {
	case ok := <-ready:
		if !ok {
			m.t.Fatal("the Rust service did not start")
		}
	case <-time.After(20 * time.Second):
		m.t.Fatal("the Rust service did not start in time")
	}
	return h
}

func (m *machine) serve(rust bool) *host {
	m.t.Helper()
	if rust {
		return m.serveRust()
	}
	return m.serveGo()
}

func (h *host) connect(name string) *client {
	h.m.t.Helper()
	c, err := net.Dial("unix", filepath.Join(h.sockets, name))
	check(h.m.t, err)
	h.m.t.Cleanup(func() { c.Close() })
	return &client{h.m.t, c, bufio.NewReader(c)}
}

// wrapper runs one of the wrappers as bot, in /.
func (h *host) wrapper(rust bool, args ...string) (out, errs string, code int) {
	h.m.t.Helper()
	args = append([]string{"--socket", filepath.Join(h.sockets, "bot")}, args...)
	var c *exec.Cmd
	if rust {
		c = exec.Command(filepath.Join(rustPrograms(h.m.t), "workfort-sudo-approve"), args...)
	} else {
		self, err := os.Executable()
		check(h.m.t, err)
		c = exec.Command(self, args...)
		c.Env = append(os.Environ(), "SUDO_APPROVER_TEST_CLIENT=1", "GORACE=atexit_sleep_ms=0")
	}
	c.Dir = "/"
	var stdout, stderr bytes.Buffer
	c.Stdout, c.Stderr = &stdout, &stderr
	err := c.Run()
	var exit *exec.ExitError
	if err != nil && !errors.As(err, &exit) {
		h.m.t.Fatal(err)
	}
	return stdout.String(), stderr.String(), c.ProcessState.ExitCode()
}

func language(rust bool) string {
	if rust {
		return "Rust"
	}
	return "Go"
}

// normal leaves out what differs from run to run.
func normal(text, id string) string { return strings.ReplaceAll(text, id, "ID") }

func TestInteropWrappersAndServices(t *testing.T) {
	seen := map[string]string{} // What the first pair printed, by step. All must agree.
	for _, rustService := range []bool{false, true} {
		for _, rustWrapper := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s wrapper with %s service", language(rustWrapper), language(rustService)), func(t *testing.T) {
				if rustService || rustWrapper {
					rustPrograms(t)
				}
				m := newMachine(t)
				m.askJob(preview, m.apply())
				h := m.serve(rustService)
				run := func(step, id string, want int, args ...string) string {
					t.Helper()
					out, errs, code := h.wrapper(rustWrapper, args...)
					if code != want {
						t.Fatalf("%s: exit code %d, want %d: %s%s", step, code, want, out, errs)
					}
					got := out + "\n--\n" + errs
					if id != "" {
						got = normal(got, id)
					} else if want == 0 && step != "jobs" {
						got = normal(got, strings.TrimSpace(out))
					}
					got = strings.ReplaceAll(got, m.dir, "DIR")
					if first, ok := seen[step]; !ok {
						seen[step] = got
					} else if first != got {
						t.Errorf("%s: got %q, and before %q", step, got, first)
					}
					return strings.TrimSpace(out)
				}
				admin := h.connect("ann")
				script := m.write("script", "#!/bin/sh\necho \"$1 $RUN_AS\"; echo err >&2; exit 3\n", 0o644)
				id := run("submit a script", "", 0, "--script", script, "a b")
				if again := run("submit it again", "", 0, "--script", script, "a b"); again != id {
					t.Errorf("another request: %s", again)
				}
				run("status", id, 0, "--status", id)
				run("output too early", id, 75, "--output", id)
				r := admin.expect("request")
				if r["id"] != id || r["script"] != m.read("script") || r["requester"] != "bot" {
					t.Fatal(r)
				}
				admin.answer(id, "approve")
				admin.expect("resolved")
				if out := run("wait", id, 3, "--wait", id); out != "a b root" {
					t.Errorf("%q", out)
				}
				run("status at the end", id, 0, "--status", id)

				id = run("a second request", "", 0, "/bin/echo", "é\u202e")
				admin.expect("request")
				admin.answer(id, "deny")
				admin.expect("resolved")
				run("denied", id, 125, "--wait", id)
				id = run("a third request", "", 0, "/bin/true")
				admin.expect("request")
				run("cancel", id, 0, "--cancel", id)
				run("cancelled", id, 125, "--output", id)
				run("cancel twice", id, 2, "--cancel", id)
				run("unknown request", "", 2, "--status", "nope")
				// The rest is the system's own text, which each language words its way.
				if _, errs, code := h.wrapper(rustWrapper, "./nope"); code != 2 || !strings.Contains(errs, ": /./nope: ") || !strings.HasSuffix(errs, " (invalid)\n") {
					t.Errorf("relative program: %d %q", code, errs)
				}

				run("jobs", "", 0, "--jobs")
				run("bad input", "", 2, "--start-job", "up", "stack=nope")
				id = run("start a job", "", 0, "--notify-agent", "agt_1", "--start-job", "up", "stack=ca")
				for m := admin.read(); m["type"] != "request"; m = admin.read() {
					if m["type"] != "resolved" {
						t.Fatal(m)
					}
				}
				admin.answer(id, "approve")
				admin.expect("resolved")
				if out := run("wait for the job", id, 0, "--wait", id); out != "done" {
					t.Errorf("%q", out)
				}
				if f := admin.expect("finished"); f["id"] != id || f["notify_agent_id"] != "agt_1" {
					t.Fatal(f)
				}
				out, _, _ := h.wrapper(rustWrapper, "--job-runs")
				if !strings.Contains(out, id+"  up  bot  exit code 0  stack=\"ca\"\n") {
					t.Errorf("%q", out)
				}
			})
		}
	}
}

// sameMessage is the message as a text to compare. Rust writes UTC as +00:00 and Go as Z.
func sameMessage(m object) string { return strings.ReplaceAll(fmt.Sprint(m), "+00:00 ", "Z ") }

// TestInteropState: each service goes on with what the other left on disk.
func TestInteropState(t *testing.T) {
	for _, rustFirst := range []bool{false, true} {
		t.Run(language(rustFirst)+" first", func(t *testing.T) {
			rustPrograms(t)
			m := newMachine(t)
			m.askJob(preview, m.apply())
			h := m.serve(rustFirst)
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

			h = m.serve(!rustFirst)
			admin, agent = h.connect("ann"), h.connect("bot")
			if now := admin.readAny(); fmt.Sprint(now) != fmt.Sprint(key) {
				t.Errorf("another key: %v, before %v", now, key)
			}
			if now := admin.expect("request"); sameMessage(now) != sameMessage(before) {
				t.Errorf("the request changed: %v, before %v", now, before)
			}
			if now := admin.expect("request"); sameMessage(now) != sameMessage(beforeJob) {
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
			h = m.serve(rustFirst)
			agent = h.connect("bot")
			for _, id := range []string{done, script, job} {
				if s := agent.state(id); s != "completed" {
					t.Errorf("%s is %s", id, s)
				}
			}
		})
	}
}
