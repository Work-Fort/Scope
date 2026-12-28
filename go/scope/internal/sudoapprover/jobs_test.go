// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// Approved jobs over the socket, with made-up accounts and a stand-in for sudo, so that this
// runs without root.

const digest = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

// deployJob installs the job deploy, which runs body with the inputs.
func (m *machine) deployJob(body string) { m.t.Helper(); m.deployJobWith(body, "timeout_seconds = 30") }

func (m *machine) deployJobWith(body, more string) {
	m.t.Helper()
	program := m.program("deploy", body)
	m.write("compose.yaml", "x", 0o644)
	m.write("jobs/deploy.toml", fmt.Sprintf(`
name = "deploy"
description = "Deploys a service"
executable = %q
args = ["to", { input = "service" }, { input = "digest" }]
accounts = ["bot", "ann"]
files = [%q]
%s
[inputs.service]
choices = ["web", "chat"]
[inputs.digest]
pattern = "sha256:[0-9a-f]{64}"
`, program, m.path("compose.yaml"), more), 0o644)
}

// appears waits until a run has created this file.
func (m *machine) appears(name string) {
	m.t.Helper()
	for began := time.Now(); !exists(m.path(name)); time.Sleep(10 * time.Millisecond) {
		if time.Since(began) > 10*time.Second {
			m.t.Fatalf("%s doesn't appear", name)
		}
	}
}

func (m *machine) chmodTo(name string, mode os.FileMode) {
	m.t.Helper()
	check(m.t, os.Chmod(m.path(name), mode))
}

func (c *client) deploy(service, digest string) object {
	c.t.Helper()
	return c.ask(object{"type": "job_start", "job": "deploy", "inputs": object{"service": service, "digest": digest}})
}

func (c *client) deployed() string {
	c.t.Helper()
	reply := c.deploy("web", digest)
	same(c.t, reply, "type", "job_started")
	return reply["id"].(string)
}

func (c *client) deployRefused(code string) {
	c.t.Helper()
	same(c.t, c.deploy("web", digest), "code", code)
}

func (c *client) switchDeploy(enabled bool) object {
	c.t.Helper()
	return c.ask(object{"type": "job_switch", "job": "deploy", "enabled": enabled})
}

// listed is the list that a request is answered with.
func (c *client) listed(kind, field string) (all []object) {
	c.t.Helper()
	reply := c.ask(object{"type": kind})
	list, ok := reply[field].([]any)
	if !ok {
		c.t.Fatalf("no %s: %v", field, reply)
	}
	for _, one := range list {
		all = append(all, one.(object))
	}
	return all
}

func (c *client) jobs() []object { c.t.Helper(); return c.listed("job_list", "jobs") }
func (c *client) runs() []object { c.t.Helper(); return c.listed("job_runs", "runs") }
func (c *client) nonce() string {
	c.t.Helper()
	return c.jobs()[0]["state"].(object)["nonce"].(string)
}

// untilGo holds the job until the test creates the file go.
func (m *machine) untilGo() string {
	return fmt.Sprintf("touch %[1]s/began\nwhile [ ! -e %[1]s/go ]; do sleep 0.02; done\ntouch %[1]s/done", m.dir)
}

func TestAJobRunsAtOnceAndIsRemembered(t *testing.T) {
	t.Setenv("EVIL", "evil") // Not passed on.
	m := newMachine(t)
	m.deployJob(`echo "$#:$1:$2:$3:$(pwd):$HOME:${EVIL-clean}"; exit 3`)
	admin, agent := m.connect(ann), m.connect(bot)
	id := agent.deployed()
	end := agent.wait(id)
	same(t, end, "state", "completed")
	same(t, end, "exit_code", 3)
	equal(t, agent.output(id), "3:to:web:"+digest+":/:/root:clean\n")
	// No request, so no admin was asked.
	admin.silent()

	m.restart()
	run := m.connect(bot).runs()[0]
	for field, want := range (object{"id": id, "account": "bot", "result": "completed", "exit_code": 3,
		"inputs": object{"service": "web", "digest": digest}}) {
		same(t, run, field, want)
	}
	isText(t, run, "started_at")
	isText(t, run, "ended_at")
}

func TestBadInputsStartNothing(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	m.deployJob("true")
	agent := m.connect(bot)
	for _, in := range [][2]string{{"other", digest}, {"web; touch /tmp/x", digest}, {"$(id)", digest}, {"-web", digest},
		{"web", "sha256:xyz"}, {"web", digest + "0"}, {"web", digest[1:]}, {"web", ""}, {"web", digest + "\n"}} {
		same(t, agent.deploy(in[0], in[1]), "code", "invalid_input")
	}
	same(t, agent.ask(object{"type": "job_start", "job": "deploy"}), "code", "invalid_input")
	for _, job := range []string{"other", "../jobs/deploy", ""} {
		same(t, agent.ask(object{"type": "job_start", "job": job}), "code", "not_found")
	}
	equal(t, len(agent.runs()), 0)
}

func TestFilesOthersCanChangeStopTheStart(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	m.deployJob("true")
	agent := m.connect(bot)
	for name, usual := range map[string]os.FileMode{"deploy": 0o755, "compose.yaml": 0o644} {
		m.chmodTo(name, 0o777)
		agent.deployRefused("unsafe_files")
		m.chmodTo(name, usual)
		agent.wait(agent.deployed())
	}
	m.chmodTo("jobs/deploy.toml", 0o666)
	agent.deployRefused("broken_job")
	m.chmodTo("jobs/deploy.toml", 0o644)
	m.chmodTo("jobs", 0o777)
	agent.deployRefused("broken_job")
	m.chmodTo("jobs", 0o755)
	equal(t, len(agent.runs()), 2)
}

func TestOnlyListedAccountsStartAndSeeAJob(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	m.deployJob("echo secret")
	id := m.connect(bot).deployed()
	m.connect(bot).wait(id)
	output := object{"type": "output", "id": id, "stream": "stdout", "offset": 0}
	for _, uid := range []uint32{bot2, guest} {
		other := m.connect(uid)
		other.deployRefused("not_allowed")
		equal(t, len(other.jobs())+len(other.runs()), 0)
		same(t, other.wait(id), "code", "not_found")
		same(t, other.ask(output), "code", "not_found")
	}
	// Root isn't listed, but sees everything.
	root := m.connect(0)
	root.deployRefused("not_allowed")
	equal(t, []int{len(root.jobs()), len(root.runs())}, []int{1, 1})
	equal(t, root.output(id), "secret\n")
	// So do admins, on the connection that also brings them requests.
	admin := m.connect(ann)
	equal(t, []int{len(admin.jobs()), len(admin.runs())}, []int{1, 1})
	same(t, admin.ask(output), "code", "not_found")
	same(t, admin.wait(admin.deployed()), "state", "completed")
	m.connect(ben).deployRefused("not_allowed")
}

func TestAJobRunsOnceAtATime(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	m.deployJob(m.untilGo())
	id := m.connect(bot).deployed()
	var all sync.WaitGroup
	codes := make([]any, 8)
	for i := range codes {
		c := m.connect(bot)
		c.send(object{"type": "job_start", "job": "deploy", "inputs": object{"service": "chat", "digest": digest}})
		all.Go(func() {
			line, _ := c.r.ReadBytes('\n')
			var reply object
			_ = json.Unmarshal(line, &reply)
			codes[i] = reply["code"]
		})
	}
	all.Wait()
	for _, code := range codes {
		equal(t, code, "already_running")
	}
	agent := m.connect(bot)
	same(t, agent.jobs()[0], "running", id)
	if _, there := agent.runs()[0]["result"]; there {
		t.Fatal("it has a result already")
	}
	m.write("go", "", 0o644)
	agent.wait(id)
	same(t, agent.wait(agent.deployed()), "state", "completed")
}

func TestARunThatTakesTooLongIsStoppedWithAllItStarted(t *testing.T) {
	t.Parallel()
	m := machineWith(t, "job_stop_seconds = 1", time.Minute)
	// The first ignores the polite request, the second left the session.
	m.deployJobWith(fmt.Sprintf(`trap '' TERM
(while :; do sleep 0.1; date +%%N > %[1]s/one; done) &
setsid sh -c 'while :; do sleep 0.1; date +%%N > %[1]s/two; done' &
wait`, m.dir), "timeout_seconds = 1")
	agent := m.connect(bot)
	began := time.Now()
	id := agent.deployed()
	end := agent.wait(id)
	same(t, end, "state", "timed_out")
	same(t, end, "exit_code", nil)
	if time.Since(began) < time.Second {
		t.Fatal("stopped too early")
	}
	before := m.read("one") + m.read("two")
	time.Sleep(500 * time.Millisecond)
	equal(t, m.read("one")+m.read("two"), before)
	same(t, agent.runs()[0], "result", "timed_out")
}

func TestOffStopsNewRunsAndNotTheOneInProgress(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	m.deployJob(m.untilGo())
	agent := m.connect(bot)
	id := agent.deployed()
	m.appears("began")
	for _, uid := range []uint32{bot, ann, guest} {
		same(t, m.connect(uid).switchDeploy(false), "code", "not_allowed")
	}
	same(t, m.connect(0).switchDeploy(false), "type", "job_switched")
	agent.deployRefused("job_off")
	equal(t, exists(m.path("done")), false)
	m.write("go", "", 0o644)
	end := agent.wait(id)
	same(t, end, "state", "completed")
	same(t, end, "exit_code", 0)
	equal(t, exists(m.path("done")), true)
	agent.deployRefused("job_off")
	// Still off after a restart, and when the file is installed again.
	m.restart()
	agent = m.connect(bot)
	agent.deployRefused("job_off")
	m.deployJob("true")
	agent.deployRefused("job_off")
	m.connect(0).switchDeploy(true)
	agent.wait(agent.deployed())
}

func TestTheNonceChangesWithEachSwitchAndInstallation(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	m.deployJob("true")
	root := m.connect(0)
	seen := []string{root.nonce()}
	equal(t, root.nonce(), seen[0])
	m.restart()
	root = m.connect(0)
	equal(t, root.nonce(), seen[0])
	for step, change := range []func(){
		func() { root.switchDeploy(false) },
		func() { root.switchDeploy(true) },
		func() { m.deployJob("true") }, // The same text once more.
		func() { m.deployJobWith("true", "timeout_seconds = 31") },
	} {
		change()
		nonce := root.nonce()
		if len(nonce) != 32 || slices.Contains(seen, nonce) {
			t.Fatalf("step %d: %s", step, nonce)
		}
		seen = append(seen, nonce)
	}
}

func TestAJobWhoseStateIsUnreadableDoesNotStart(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	m.deployJob("true")
	root := m.connect(0)
	root.switchDeploy(false)
	m.write("state/job-state/deploy.json", "{", 0o600)
	m.connect(bot).deployRefused("internal")
	isText(t, root.jobs()[0], "error")
	root.switchDeploy(true)
	agent := m.connect(bot)
	agent.wait(agent.deployed())
}

func TestARunGoesOnAndKeepsItsJobBusyAcrossARestart(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	m.deployJob(m.untilGo())
	id := m.connect(bot).deployed()
	m.appears("began")
	m.restart()
	agent := m.connect(bot)
	agent.deployRefused("already_running")
	equal(t, agent.state(id), "running")
	m.write("go", "", 0o644)
	same(t, agent.wait(id), "state", "unknown")
	same(t, agent.wait(agent.deployed()), "state", "completed")
}

// editRun changes a stored run.
func (m *machine) editRun(id string, change func(object)) {
	m.t.Helper()
	name := "state/job-runs/" + id + "/run.json"
	var run object
	check(m.t, json.Unmarshal([]byte(m.read(name)), &run))
	change(run)
	b, err := json.Marshal(run)
	check(m.t, err)
	m.write(name, string(b), 0o600)
}

func TestARunFromBeforeARestartStillHasItsTimeLimit(t *testing.T) {
	t.Parallel()
	m := machineWith(t, "job_stop_seconds = 1", time.Minute)
	m.deployJobWith(m.untilGo(), "timeout_seconds = 3")
	id := m.connect(bot).deployed()
	m.appears("began")
	// Only the restarted service may stop it here.
	m.editRun(id, func(run object) { run["timeout_seconds"] = 0 })
	m.restart()
	same(t, m.connect(bot).wait(id), "state", "timed_out")
	equal(t, exists(m.path("done")), false)
}

func TestARunThatNeverBeganIsNotStartedLater(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	m.deployJob("echo x >> " + m.path("count"))
	id := m.connect(bot).deployed()
	m.connect(bot).wait(id)
	check(t, os.Remove(m.path("state/job-runs/"+id+"/process")))
	m.editRun(id, func(run object) { delete(run, "result") })
	m.restart()
	same(t, m.connect(bot).wait(id), "state", "not_run")
	// After a restart of the machine, nobody knows.
	m.editRun(id, func(run object) { delete(run, "result"); run["boot_id"] = "earlier" })
	m.restart()
	same(t, m.connect(bot).wait(id), "state", "unknown")
	equal(t, m.lines("count"), 1)
}

func TestTheLastHundredRunsAreKept(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	m.deployJob("true")
	agent := m.connect(bot)
	first := agent.deployed()
	agent.wait(first)
	for range 101 {
		agent.wait(agent.deployed())
	}
	same(t, agent.wait(first), "code", "not_found")
	equal(t, exists(m.path("state/job-runs/"+first)), false)
	equal(t, len(agent.runs()), 100)
}

func TestTheWrapperStartsAndListsJobs(t *testing.T) {
	t.Parallel()
	if me() == 0 {
		t.Skip("these tests don't run as root")
	}
	m := machineWith(t, "job_stop_seconds = 0", time.Minute)
	m.deployJobWith(`echo "out $2"; [ "$2" = web ] || sleep 60; exit 7`, "timeout_seconds = 1")
	m.accounts.remove(ann)
	m.accounts.set(me(), "ann", "ann", "wheel")
	listener, err := Bind(m.path("socket"))
	check(t, err)
	served := make(chan struct{})
	go func() { defer close(served); _ = m.service.Serve(listener) }()
	t.Cleanup(func() { listener.Close(); <-served })
	wrapper := m.path("workfort-sudo-approve")
	if out, err := exec.Command("go", "build", "-o", wrapper, "../../cmd/workfort-sudo-approve").CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	run := func(args ...string) (int, string, string) {
		t.Helper()
		c := exec.Command(wrapper, append([]string{"--socket", m.path("socket")}, args...)...)
		var out, errs bytes.Buffer
		c.Stdout, c.Stderr = &out, &errs
		_ = c.Run()
		return c.ProcessState.ExitCode(), out.String(), errs.String()
	}
	has := func(text string, parts ...string) {
		t.Helper()
		for _, part := range parts {
			if !strings.Contains(text, part) {
				t.Fatalf("no %q in %q", part, text)
			}
		}
	}
	start := func(service string) string {
		t.Helper()
		code, id, errs := run("--start-job", "deploy", service, "digest="+digest)
		if code != 0 {
			t.Fatal(errs)
		}
		return strings.TrimSpace(id)
	}
	id := start("service=web")
	code, out, _ := run("--wait", id)
	equal(t, []any{code, out}, []any{7, "out web\n"})
	slow := start("service=chat")
	code, out, _ = run("--wait", slow)
	equal(t, []any{code, out}, []any{124, "out chat\n"})
	_, out, _ = run("--job-runs")
	shown := strings.Split(out, "\n")
	has(shown[0], slow, "timed out")
	has(shown[1], id, "exit code 7", `service="web"`)
	_, out, _ = run("--jobs")
	if !strings.HasPrefix(out, "deploy (on)\n") {
		t.Fatal(out)
	}
	has(out, "<service> <digest>", "one of web, chat")
	code, _, errs := run("--start-job", "deploy", "service=x", "digest="+digest)
	equal(t, code, 2)
	has(errs, "invalid_input")
}

// jobScript is a job file that installs itself.
func jobScript(installer, executable string) string {
	return fmt.Sprintf(`#!%s install-job
name = "deploy"
description = "Deploys a service"
executable = %q
args = ["now"]
accounts = ["deployer", "bot"]
timeout_seconds = 30
`, installer, executable)
}

func TestAJobFileIsShownInFullWhenAnAgentAsksToInstallIt(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	// The real program insists on root, so a stand-in takes its place.
	installer := m.program("workfort-sudo-approver", `cat "$2"`)
	file := jobScript(installer, "/usr/bin/true")
	agent := m.connect(bot)
	id := agent.submitWith(object{"argv": []string{}, "script": file})
	admin := m.connect(ann)
	request := admin.expect("request")
	same(t, request, "script", file)
	same(t, request, "inline_approve", nil)
	equal(t, request["argv"].([]any)[1], any("install-job"))
	same(t, request, "warnings", []any{
		"This installs the job deploy. deployer, bot can then run it as root at any time, without asking"})
	admin.answer(id, "approve")
	same(t, agent.wait(id), "exit_code", 0)
	equal(t, agent.output(id), file)
	// One that asks every time says so, and who prepares it.
	admin.expect("resolved")
	asks := strings.Replace(file, "= 30", "= 30\nask_every_time = true\n[preparation]\naccount = \"guest\"\nexecutable = \"/usr/bin/true\"\ntimeout_seconds = 9", 1)
	agent.submitWith(object{"argv": []string{}, "script": asks})
	warnings := fmt.Sprint(admin.expect("request")["warnings"])
	if !strings.Contains(warnings, "an admin approves each run") || !strings.Contains(warnings, "preparation runs as guest") {
		t.Fatal(warnings)
	}
	same(t, agent.ask(object{"type": "submit", "cwd": "/", "argv": []string{},
		"script": strings.ReplaceAll(asks, "guest", "bot2")}), "code", "invalid")
	// Switching a job on needs the Review window too.
	agent.submit(installer, "job-on", "deploy")
	request = admin.expect("request")
	same(t, request, "inline_approve", nil)
	if warnings := fmt.Sprint(request["warnings"]); !strings.Contains(warnings, "jobs") {
		t.Fatal(warnings)
	}
}

func TestACommandOnTheApproversOwnFilesNeedsTheReviewWindow(t *testing.T) {
	t.Parallel()
	m := machineWith(t, "inline_approve_max_length = 200\nmax_requests_per_window = 100", time.Minute)
	m.deployJob("true")
	admin, agent := m.connect(ann), m.connect(bot)
	check(t, os.Mkdir(m.path("other"), 0o755))
	check(t, os.Symlink(m.path("state/job-state"), m.path("other/link")))
	ask := func(cwd string, want bool, argv ...string) {
		t.Helper()
		id := agent.submitWith(object{"argv": argv, "cwd": cwd})
		request := admin.expect("request")
		admin.answer(id, "deny")
		admin.expect("resolved")
		warned := strings.Contains(fmt.Sprint(request["warnings"]), "the sudo approver")
		// Only the warning may make the difference.
		if warned != want || (request["inline_approve"] == true) == warned {
			t.Fatalf("%v in %s: %v", argv, cwd, request)
		}
	}
	for _, path := range []string{
		m.path("state/job-state/deploy.json"), m.path("jobs/deploy.toml"), m.path("plans/x"),
		m.path("other/link/deploy.json"), "--file=" + m.path("state/job-state/deploy.json"),
		"-f" + m.path("jobs/deploy.toml"), m.path("state/job-state"), m.path("conf/my.toml"), m.path("conf"),
		m.path("other") + "/..", "/", "-C/", "--root=/",
	} {
		ask("/", true, "rm", path)
	}
	ask("/", true, "cp", "/etc/hosts", m.path("jobs"))
	ask("/", true, "tar", "-C", "/")
	ask(m.dir, true, "rm", ".")
	ask(m.path("other"), true, "rm", "..")
	ask(m.path("state/job-state"), true, "rm", "deploy.json")
	for _, fine := range []string{"/etc/hosts", "web/", "https://example.com/", "nginx",
		m.path("other/job-state/deploy.json"), m.path("other")} {
		ask("/", false, "rm", fine)
	}
}

func TestAJobThatCanRunAnythingIsPointedOut(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	installer := m.program("workfort-sudo-approver", "true")
	docker, shutdown := m.program("docker", "true"), m.program("shutdown", "true")
	admin := m.connect(ann)
	for _, c := range [][3]string{
		{"/bin/sh", "The job's program ", "is a shell or interpreter"},
		{shutdown, "In the job: ", "powers off the machine"},
		{docker, "The job's program ", "docker can start other programs"},
		{installer, "The job's program ", "can change which jobs run as root"},
	} {
		m.connect(bot).submitWith(object{"argv": []string{}, "script": jobScript(installer, c[0])})
		warnings := admin.expect("request")["warnings"].([]any)
		second := warnings[1].(string)
		if !strings.Contains(warnings[0].(string), "without asking") || !strings.HasPrefix(second, c[1]) || !strings.Contains(second, c[2]) {
			t.Fatal(warnings)
		}
	}
}

func TestAJobFileThatCouldNotBeInstalledIsRefusedAtOnce(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	installer, open := m.program("workfort-sudo-approver", "true"), m.program("open", "true")
	m.chmodTo("open", 0o777)
	good := jobScript(installer, "/usr/bin/true")
	admin, agent := m.connect(ann), m.connect(bot)
	with := func(old, now string) string { return strings.Replace(good, old, now, 1) }
	for _, c := range []struct {
		script, why string
		args        []string
	}{
		{with("= 30", "= 0"), "timeout_seconds", nil},
		{with("name =", "nam ="), "nam", nil},
		{with(`"now"`, `{ input = "x" }`), "no input", nil},
		{jobScript(installer, "/no/such"), "/no/such", nil},
		// Opening a device can do something, so it must not come to that.
		{jobScript(installer, "/dev/null"), "/dev/null", nil},
		{jobScript(installer, open), "writable by others", nil},
		// The script must be the job file and nothing else.
		{good, "no arguments", []string{"x"}},
		{with("install-job", "--config"), "install-job in", nil},
		{with(" install-job", ""), "install-job in", nil},
	} {
		reply := agent.ask(object{"type": "submit", "cwd": "/", "argv": nonNil(c.args), "script": c.script})
		same(t, reply, "code", "invalid")
		says(t, reply, "message", c.why)
	}
	admin.silent()
	agent.submitWith(object{"argv": []string{}, "script": good})
	admin.expect("request")
}

func TestEverythingInTheJobsFoldersIsCheckedAtEveryStart(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	m.write("repo/deep/file", "x", 0o644)
	m.deployJobWith("echo x >> "+m.path("ran"), fmt.Sprintf("timeout_seconds = 30\nfolders = [%q]", m.path("repo")))
	agent := m.connect(bot)
	same(t, agent.wait(agent.deployed()), "state", "completed")
	m.chmodTo("repo/deep/file", 0o666)
	end := agent.wait(agent.deployed())
	same(t, end, "state", "not_run")
	says(t, end, "reason", "deep/file is writable by others")
	equal(t, m.lines("ran"), 1)
}
