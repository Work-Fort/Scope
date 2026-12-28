// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"bufio"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// A machine with made-up accounts and a stand-in for sudo, and a client for the service's
// socket protocol.

func TestMain(m *testing.M) {
	RunLauncher() // Commands start through this program, as in the service.
	unix.Umask(0o022)
	if os.Getenv("SUDO_APPROVER_TEST_CLIENT") == "1" {
		// This program as the wrapper: see interop_test.go.
		code, err := RunClient(os.Args[1:])
		if err != nil {
			fmt.Fprintf(os.Stderr, "workfort-sudo-approve: %v\n", err)
			code = 2
		}
		os.Exit(code)
	}
	os.Exit(m.Run())
}

// Far from the user IDs that real accounts get: some tests give the account that runs them a
// made-up name next to these.
const (
	ann uint32 = 4_000_001 + iota
	ben
	bot
	bot2
	guest
)

type fakeAccount struct {
	name   string
	groups []string
}

type fakeAccounts struct {
	mu    sync.Mutex
	table map[uint32]fakeAccount
}

func (f *fakeAccounts) ByUID(uid uint32) (*Account, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if a, ok := f.table[uid]; ok {
		return &Account{uid, a.name}, nil
	}
	return nil, nil
}

func (f *fakeAccounts) ByName(name string) (*Account, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for uid, a := range f.table {
		if a.name == name {
			return &Account{uid, name}, nil
		}
	}
	return nil, nil
}

func (f *fakeAccounts) Groups(a Account) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if a, ok := f.table[a.UID]; ok {
		return slices.Clone(a.groups), nil
	}
	return nil, errors.New("no such account")
}

func (f *fakeAccounts) GroupExists(string) (bool, error) { return true, nil }

// DirectUse: someone with the made-up group has-key has a login key.
func (f *fakeAccounts) DirectUse(a Account) []string {
	if groups, _ := f.Groups(a); slices.Contains(groups, "has-key") {
		return []string{"it has SSH keys"}
	}
	return nil
}

func (f *fakeAccounts) set(uid uint32, name string, groups ...string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.table[uid] = fakeAccount{name, groups}
}

func (f *fakeAccounts) remove(uid uint32) {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.table, uid)
}

// machine is one machine: its accounts and files stay when the service restarts.
type machine struct {
	t        *testing.T
	dir      string
	accounts *fakeAccounts
	extra    string // More lines of the config.
	repeat   time.Duration
	service  *Service
	state    string // The name of the folder with the service's state.
}

func me() uint32 { return uint32(os.Getuid()) }

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func newMachine(t *testing.T) *machine { return machineWith(t, "", time.Minute) }

func tempDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "sudoapprover")
	check(t, err)
	dir, err = filepath.EvalSymlinks(dir)
	check(t, err)
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}

func machineWith(t *testing.T, extra string, repeat time.Duration) *machine {
	t.Helper()
	m := &machine{t: t, dir: tempDir(t), extra: extra, repeat: repeat, state: "state"}
	m.write("sudo", "#!/bin/sh\nwhile [ \"$1\" != -- ]; do [ \"$1\" != -u ] || export RUN_AS=\"$2\"; shift; done\nshift\nexec \"$@\"\n", 0o755)
	m.accounts = &fakeAccounts{table: map[uint32]fakeAccount{
		0: {"root", []string{"root"}}, ann: {"ann", []string{"ann", "wheel"}}, ben: {"ben", []string{"ben", "wheel"}},
		bot: {"bot", []string{"bot"}}, bot2: {"bot2", []string{"bot2"}}, guest: {"guest", []string{"guest"}},
	}}
	m.restart()
	return m
}

// restart starts a new service on what the old one left on disk.
func (m *machine) restart() {
	m.t.Helper()
	m.write("conf/my.toml", fmt.Sprintf(
		"admin_group = \"wheel\"\nagent_accounts = [\"bot\", \"bot2\"]\nstate_dir = %q\njobs_dir = %q\nplans_dir = %q\nsudo_path = %q\n%s",
		m.path("state"), m.path("jobs"), m.path("plans"), m.path("sudo"), m.extra), 0o644)
	c, err := LoadConfig(m.path("conf/my.toml"), me())
	check(m.t, err)
	m.service, err = NewService(c, "pc", m.accounts, me())
	check(m.t, err)
	m.service.repeatFinished = m.repeat
}

// restartWhilePreparing restarts the service while it prepares a job. A real service is gone
// by then, but here it still waits for the preparation, and notes its end once the new one
// stops it. So the new one gets a copy of the state. Works once for each machine.
func (m *machine) restartWhilePreparing() {
	m.t.Helper()
	check(m.t, exec.Command("cp", "-a", m.path("state"), m.path("state-copy")).Run())
	m.state = "state-copy"
	m.restart()
}

// path is a path in the machine's folder. state is what the service uses now.
func (m *machine) path(name string) string {
	if name == "state" || strings.HasPrefix(name, "state/") {
		name = m.state + strings.TrimPrefix(name, "state")
	}
	return filepath.Join(m.dir, name)
}

// write writes a file, replacing one that is there, with exactly this mode.
func (m *machine) write(name, text string, mode os.FileMode) string {
	m.t.Helper()
	path := m.path(name)
	check(m.t, os.MkdirAll(filepath.Dir(path), 0o755))
	_ = os.Remove(path)
	check(m.t, os.WriteFile(path, []byte(text), mode))
	check(m.t, os.Chmod(path, mode))
	return path
}

// program is one that only the "root" of these tests can change.
func (m *machine) program(name, body string) string {
	return m.write(name, "#!/bin/sh\n"+body+"\n", 0o755)
}

func (m *machine) read(name string) string {
	m.t.Helper()
	b, err := os.ReadFile(m.path(name))
	check(m.t, err)
	return string(b)
}

func (m *machine) record(id string) string { return m.path("state/requests/" + id + "/request.json") }

// set changes a field of a stored request.
func (m *machine) set(id, field string, value any) {
	m.t.Helper()
	b, err := os.ReadFile(m.record(id))
	check(m.t, err)
	var r object
	check(m.t, json.Unmarshal(b, &r))
	r[field] = value
	b, err = json.Marshal(r)
	check(m.t, err)
	check(m.t, os.WriteFile(m.record(id), b, 0o600))
}

// age makes the request look as if it was made long ago.
func (m *machine) age(id string) { m.set(id, "created_at", "2026-01-01T00:00:00Z") }

func (m *machine) connect(uid uint32) *client {
	m.t.Helper()
	ours, theirs := socketPair(m.t)
	go m.service.connection(uid, theirs)
	m.t.Cleanup(func() { ours.Close() })
	return &client{m.t, ours, bufio.NewReader(ours)}
}

func socketPair(t *testing.T) (ours, theirs net.Conn) {
	t.Helper()
	fds, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_STREAM|unix.SOCK_CLOEXEC, 0)
	check(t, err)
	var ends [2]net.Conn
	for i, fd := range fds {
		f := os.NewFile(uintptr(fd), "socket")
		ends[i], err = net.FileConn(f)
		check(t, err)
		f.Close()
	}
	return ends[0], ends[1]
}

type object = map[string]any

type client struct {
	t *testing.T
	c net.Conn
	r *bufio.Reader
}

func (c *client) sendRaw(line string) {
	c.t.Helper()
	_, err := c.c.Write([]byte(line))
	check(c.t, err)
}

func (c *client) send(message object) {
	c.t.Helper()
	b, err := json.Marshal(message)
	check(c.t, err)
	c.sendRaw(string(b) + "\n")
}

// readAny is the next message, or nil once the connection is closed.
func (c *client) readAny() object {
	c.t.Helper()
	check(c.t, c.c.SetReadDeadline(time.Now().Add(10*time.Second)))
	line, err := c.r.ReadBytes('\n')
	if errors.Is(err, os.ErrDeadlineExceeded) {
		c.t.Fatal("no message in time")
	}
	var message object
	_ = json.Unmarshal(line, &message)
	return message
}

// read leaves out the key that every admin gets first.
func (c *client) read() object {
	c.t.Helper()
	for {
		if m := c.readAny(); m["type"] != "device_key" {
			return m
		}
	}
}

func (c *client) expect(kind string) object {
	c.t.Helper()
	m := c.read()
	if m["type"] != kind {
		c.t.Fatalf("got %v, want a %s", m, kind)
	}
	return m
}

// silent fails if a message other than device_key comes.
func (c *client) silent() {
	c.t.Helper()
	for {
		check(c.t, c.c.SetReadDeadline(time.Now().Add(200*time.Millisecond)))
		line, err := c.r.ReadString('\n')
		if err != nil {
			return
		}
		if !strings.Contains(line, "device_key") {
			c.t.Fatalf("unexpected message: %s", line)
		}
	}
}

func (c *client) ask(message object) object {
	c.t.Helper()
	c.send(message)
	return c.read()
}

func (c *client) submit(argv ...string) string {
	c.t.Helper()
	return c.submitWith(object{"argv": argv})
}

func (c *client) submitWith(fields object) string {
	c.t.Helper()
	fields["type"] = "submit"
	if fields["cwd"] == nil {
		fields["cwd"] = "/"
	}
	reply := c.ask(fields)
	if reply["type"] != "submitted" {
		c.t.Fatalf("not submitted: %v", reply)
	}
	return reply["id"].(string)
}

func (c *client) answer(id, decision string) {
	c.t.Helper()
	c.send(object{"type": "answer", "id": id, "decision": decision})
}

func (c *client) wait(id string) object {
	c.t.Helper()
	return c.ask(object{"type": "status", "id": id, "wait": true})
}

// state is "none" for a request that isn't there.
func (c *client) state(id string) string {
	c.t.Helper()
	if s, ok := c.ask(object{"type": "status", "id": id})["state"].(string); ok {
		return s
	}
	return "none"
}

// output is what the command printed to its standard output.
func (c *client) output(id string) string {
	c.t.Helper()
	reply := c.ask(object{"type": "output", "id": id, "stream": "stdout", "offset": 0})
	data, ok := reply["data"].(string)
	if !ok {
		c.t.Fatalf("no output: %v", reply)
	}
	b, err := base64.StdEncoding.DecodeString(data)
	check(c.t, err)
	return string(b)
}

// A job that asks every time.

// preview prints a preview and saves it as the plan.
const preview = `echo "$RUN_AS would change $1" | tee "$2"`

// askJob installs the job up: prepare gets the stack and where to save the plan, apply the
// stack and the plan.
func (m *machine) askJob(prepare, apply string) {
	m.t.Helper()
	if me() == 0 {
		m.t.Skip("these tests don't run as root")
	}
	m.accounts.set(me(), "preview", "preview")
	prepare, apply = m.program("prepare", prepare), m.program("apply", apply)
	m.write("Pulumi.yaml", "x", 0o644)
	m.write("repo/index.ts", "x", 0o644)
	m.write("repo/src/dns.ts", "x", 0o644)
	m.install(fmt.Sprintf(`
name = "up"
description = "Deploys a stack"
executable = %q
args = [{ input = "stack" }, { saved_plan = true }]
accounts = ["bot", "bot2"]
files = [%q]
folders = [%q]
timeout_seconds = 30
ask_every_time = true
[preparation]
account = "preview"
executable = %q
args = [{ input = "stack" }, { saved_plan = true }]
timeout_seconds = 30
[inputs.stack]
choices = ["dns", "ca"]
`, apply, m.path("Pulumi.yaml"), m.path("repo"), prepare))
}

// install installs the text as the job up.
func (m *machine) install(text string) { m.t.Helper(); m.write("jobs/up.toml", text, 0o644) }

func (m *machine) editJob(from, to string) {
	m.t.Helper()
	text := m.read("jobs/up.toml")
	if !strings.Contains(text, from) {
		m.t.Fatalf("the job has no %q", from)
	}
	m.install(strings.Replace(text, from, to, 1))
}

func (m *machine) plan(id string) string { return m.path("state/job-runs/" + id + "/plan") }

// nothingLeft: nothing of the plan is left, and the job never ran.
func (m *machine) nothingLeft(id string) {
	m.t.Helper()
	plans, _ := os.ReadDir(m.path("plans"))
	if exists(m.plan(id)) || len(plans) != 0 || exists(m.path("applied")) {
		m.t.Fatalf("something of %s is left", id)
	}
}

// apply leaves what it got in the file applied.
func (m *machine) apply() string {
	return fmt.Sprintf(`echo "$RUN_AS $1 $(cat "$2")" >> %s; echo done`, m.path("applied"))
}

func (c *client) up() object {
	c.t.Helper()
	return c.ask(object{"type": "job_start", "job": "up", "inputs": object{"stack": "ca"}})
}

func (c *client) asked() string {
	c.t.Helper()
	reply := c.up()
	if reply["type"] != "job_started" || reply["asks"] != true {
		c.t.Fatalf("not asked: %v", reply)
	}
	return reply["id"].(string)
}

// askedFor starts the job for an agent that is to be woken at its end.
func (c *client) askedFor(agent string) string {
	c.t.Helper()
	reply := c.ask(object{"type": "job_start", "job": "up", "inputs": object{"stack": "ca"}, "notify_agent_id": agent})
	if reply["type"] != "job_started" {
		c.t.Fatalf("not started: %v", reply)
	}
	return reply["id"].(string)
}

// unprepared starts the job, and expects that it ends before anyone is asked.
func (c *client) unprepared(why string) string {
	c.t.Helper()
	id := c.asked()
	end := c.wait(id)
	reason, _ := end["reason"].(string)
	if !strings.Contains(reason, why) || end["state"] != "not_run" && end["state"] != "timed_out" {
		c.t.Fatalf("got %v, want %q", end, why)
	}
	return id
}

const (
	// aboutUp is the start of what an admin reads about the job up of askJob.
	aboutUp = "Job: up\nDescription: Deploys a stack\nInput stack: ca\nPreview made by the account: preview\nSHA-256 of the saved plan: "
	// printedBy separates it from the preview.
	printedBy = "\n\nWhat follows was printed by preview:\n\n"
)

// previewParts are the SHA-256 of the plan and the preview, as an admin reads them.
func previewParts(t *testing.T, request object) (sum, text string) {
	t.Helper()
	details, _ := request["details"].(string)
	rest, ok := strings.CutPrefix(details, aboutUp)
	sum, text, ok2 := strings.Cut(rest, printedBy)
	if !ok || !ok2 {
		t.Fatalf("unexpected details: %q", details)
	}
	return sum, text
}

func TestSmoke(t *testing.T) {
	m := newMachine(t)
	admin, agent := m.connect(ann), m.connect(bot)
	id := agent.submit("/bin/echo", "hello")
	if r := admin.expect("request"); r["id"] != id || r["requester"] != "bot" {
		t.Fatal(r)
	}
	admin.answer(id, "approve")
	admin.expect("resolved")
	if end := agent.wait(id); end["state"] != "completed" || end["exit_code"] != 0.0 {
		t.Fatal(end)
	}
	if out := agent.output(id); out != "hello\n" {
		t.Fatalf("%q", out)
	}
	m.askJob(preview, m.apply())
	id = agent.asked()
	r := admin.expect("request")
	if _, text := previewParts(t, r); text != "preview would change ca\n" {
		t.Fatalf("%q", text)
	}
	admin.answer(id, "approve")
	admin.expect("resolved")
	if end := agent.wait(id); end["state"] != "completed" || end["exit_code"] != 0.0 {
		t.Fatal(end)
	}
	if got := m.read("applied"); got != "root ca preview would change ca\n" {
		t.Fatalf("%q", got)
	}
}
