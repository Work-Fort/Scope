// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"slices"
	"strings"
	"testing"
	"time"
)

// Jobs that ask every time, with made-up accounts and a stand-in for sudo.
//
// The account that prepares them, preview, has the user ID of whoever runs the tests, because
// only root could give files to another. So these can't run as root; root.sh has the same with
// real accounts.

// wantFieldsAsked fails unless the message has these values.
func wantFieldsAsked(t *testing.T, got, want object) {
	t.Helper()
	for name, v := range want {
		if got[name] != v {
			t.Fatalf("%s is %v, want %v: %v", name, got[name], v, got)
		}
	}
}

func wantIn(t *testing.T, value any, part string) {
	t.Helper()
	if s, _ := value.(string); !strings.Contains(s, part) {
		t.Fatalf("%v doesn't contain %q", value, part)
	}
}

// askedMachine is one with the job up, and an admin and an agent.
func askedMachine(t *testing.T, extra, prepare string) *machine {
	t.Helper()
	m := machineWith(t, extra, time.Minute)
	m.askJob(prepare, m.apply())
	return m
}

func waitForFileAsked(t *testing.T, path string) {
	t.Helper()
	for since := time.Now(); !exists(path); time.Sleep(10 * time.Millisecond) {
		if time.Since(since) > 10*time.Second {
			t.Fatalf("%s doesn't appear", path)
		}
	}
}

func (c *client) acknowledge(id string) {
	c.t.Helper()
	c.send(object{"type": "finished_ack", "id": id})
}

func (m *machine) chmod(name string, mode uint32) {
	m.t.Helper()
	check(m.t, chmodRaw(m.path(name), mode))
}

func TestAnAdminReviewsThePreviewAndTheJobRunsWithItsPlan(t *testing.T) {
	t.Parallel()
	m := askedMachine(t, "", preview)
	admin, agent := m.connect(ann), m.connect(bot)
	id := agent.asked()
	request := admin.expect("request")
	wantFieldsAsked(t, request, object{"id": id, "requester": "bot"})
	sum, text := previewParts(t, request)
	if text != "preview would change ca\n" || sum != sha([]byte(text)) || request["inline_approve"] == true {
		t.Fatal(request)
	}
	plan := m.plan(id)
	if got, want := fmt.Sprint(request["argv"]), fmt.Sprint([]string{m.path("apply"), "ca", plan}); got != want {
		t.Fatalf("got %s, want %s", got, want)
	}
	if w, _ := request["warnings"].([]any); len(w) > 0 {
		t.Fatal(w)
	}

	// Root's copy, and nothing left where the other account could write.
	s, err := stat(plan)
	check(t, err)
	if s.Mode&0o777 != 0o400 {
		t.Fatalf("%o", s.Mode)
	}
	if left, err := os.ReadDir(m.path("plans")); err != nil || len(left) != 0 {
		t.Fatal(left, err)
	}
	if agent.state(id) != "open" || exists(m.path("applied")) {
		t.Fatal("it doesn't wait")
	}
	reply := m.connect(bot2).up()
	wantFieldsAsked(t, reply, object{"code": "already_running"})
	wantIn(t, reply["message"], "waits for an admin")

	// Only an admin's approval counts.
	agent.answer(id, "approve")
	agent.expect("error")
	admin.answer(id, "yes")
	wantFieldsAsked(t, admin.expect("error"), object{"code": "invalid_decision"})
	if exists(m.path("applied")) {
		t.Fatal("it ran")
	}
	admin.answer(id, "approve")
	wantFieldsAsked(t, admin.expect("resolved"), object{"outcome": "approved"})
	wantFieldsAsked(t, agent.wait(id), object{"state": "completed", "exit_code": 0.0, "answered_by": "ann"})
	if out := agent.output(id); out != "done\n" {
		t.Fatalf("%q", out)
	}
	if got := m.read("applied"); got != "root ca preview would change ca\n" || exists(plan) {
		t.Fatalf("%q", got)
	}

	// Used up.
	admin.answer(id, "approve")
	wantFieldsAsked(t, admin.expect("error"), object{"code": "not_open"})
	if got := m.read("applied"); strings.Count(got, "\n") != 1 {
		t.Fatalf("%q", got)
	}
}

// installPlain installs a job without a preparation.
func (m *machine) installPlain(body, more string) {
	m.t.Helper()
	m.install(fmt.Sprintf("name = \"up\"\ndescription = \"x\"\nexecutable = %q\naccounts = [\"bot\"]\ntimeout_seconds = 9\n%s",
		m.program("apply", body), more))
}

func TestAJobWithoutAPreparationAsksToo(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	m.installPlain("echo hi", "ask_every_time = true\n")
	admin, agent := m.connect(ann), m.connect(bot)
	id := agent.ask(object{"type": "job_start", "job": "up"})["id"].(string)
	request := admin.expect("request")
	wantFieldsAsked(t, request, object{"details": "Job: up\nDescription: x\n"})
	if request["inline_approve"] == true {
		t.Fatal(request)
	}
	admin.answer(id, "approve")
	agent.wait(id)
	if out := agent.output(id); out != "hi\n" {
		t.Fatalf("%q", out)
	}
}

func TestAPreviewThatCanNotBeReviewedAsksNobody(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	admin, agent := m.connect(ann), m.connect(bot)
	for _, c := range [][2]string{
		{fmt.Sprintf("echo x > $2; head -c %d /dev/zero", maxDetails+1), "split the change"},
		{`echo x > $2; printf 'a\377b'`, "UTF-8"},
		{"echo x > $2; echo", "nothing to review"},
		{"echo x > $2; echo out; echo err >&2; exit 4", "exit code 4"},
		{"echo x", "no plan"},
		{"echo x; ln -s /etc/passwd $2", "plan can't be opened"},
	} {
		m.askJob(c[0], m.apply())
		id := agent.unprepared(c[1])
		m.nothingLeft(id)
		if c[1] == "exit code 4" {
			if out := agent.output(id); out != "out\n" {
				t.Fatalf("%q", out)
			}
		}
	}
	admin.silent()
	// Exactly the limit is fine, and none of it is cut off: neither for what the service
	// writes above it, nor when JSON writes each character as six.
	m.askJob(fmt.Sprintf(`echo x > $2; head -c %d /dev/zero | tr '\0' '\1'`, maxDetails), m.apply())
	agent.asked()
	if _, text := previewParts(t, admin.expect("request")); text != strings.Repeat("\x01", maxDetails) {
		t.Fatal("cut off")
	}
}

func TestAPreparationHasATimeLimitAndCanBeWithdrawn(t *testing.T) {
	t.Parallel()
	m := machineWith(t, "job_stop_seconds = 1", time.Minute)
	m.askJob("touch "+m.path("began")+"; sleep 60", "true")
	m.editJob("true }]\ntimeout_seconds = 30", "true }]\ntimeout_seconds = 1")
	admin, agent := m.connect(ann), m.connect(bot)
	m.nothingLeft(agent.unprepared("timeout_seconds"))
	m.editJob("true }]\ntimeout_seconds = 1", "true }]\ntimeout_seconds = 30")
	began := time.Now()
	id := agent.asked()
	if s := agent.state(id); s != "preparing" {
		t.Fatal(s)
	}
	cancel := object{"type": "cancel", "id": id}
	wantFieldsAsked(t, m.connect(bot2).ask(cancel), object{"code": "not_found"})
	agent.ask(cancel)
	wantFieldsAsked(t, agent.wait(id), object{"state": "cancelled"})
	if time.Since(began) > 20*time.Second {
		t.Fatal("too slow")
	}
	m.nothingLeft(id)
	admin.silent()
}

func TestWithoutApprovalThePlanIsRemovedAndNothingRuns(t *testing.T) {
	t.Parallel()
	m := askedMachine(t, "expires_after_seconds = 100", preview)
	for _, how := range []string{"denied", "cancelled", "expired"} {
		admin, agent := m.connect(ann), m.connect(bot)
		id := agent.asked()
		admin.expect("request")
		if !exists(m.plan(id)) {
			t.Fatal("no plan")
		}
		switch how {
		case "denied":
			admin.answer(id, "deny")
		case "cancelled":
			agent.ask(object{"type": "cancel", "id": id})
		default:
			m.set(id, "expires_at", "2026-01-01T00:00:00Z")
			m.restart()
			m.service.tick()
			agent = m.connect(bot)
		}
		wantFieldsAsked(t, agent.wait(id), object{"state": how})
		m.nothingLeft(id)
		// An approval that comes too late.
		late := m.connect(ben)
		late.answer(id, "approve")
		wantFieldsAsked(t, late.expect("error"), object{"code": "not_open"})
		m.nothingLeft(id)
		runs := agent.ask(object{"type": "job_runs"})["runs"].([]any)
		wantFieldsAsked(t, runs[0].(object), object{"result": how})
	}
}

func TestAChangeAfterThePreviewStopsTheRun(t *testing.T) {
	t.Parallel()
	m := machineWith(t, "max_requests_per_window = 100", time.Minute)
	agent := m.connect(bot)
	for _, c := range [][2]string{
		{"plan", "saved plan changed"},
		{"plan mode", "writable by others"},
		{"Pulumi.yaml", "Pulumi.yaml changed"},
		{"repo/src/dns.ts", "repo changed"},
		{"added", "repo changed"},
		{"removed", "repo changed"},
		{"someone's file", "dns.ts is writable by others"},
		{"apply", "program or folder changed"},
		{"folder", "writable by others"},
		{"job", "job file changed"},
		{"off", "switched the job up off"},
		{"account", "your account changed"},
	} {
		what := c[0]
		m.askJob(preview, m.apply())
		admin := m.connect(ann)
		id := agent.asked()
		admin.expect("request")
		switch what {
		case "plan":
			check(t, os.Remove(m.plan(id)))
			check(t, os.WriteFile(m.plan(id), []byte("another"), 0o644))
		case "plan mode":
			check(t, os.Chmod(m.plan(id), 0o666))
		case "Pulumi.yaml", "repo/src/dns.ts":
			check(t, os.WriteFile(m.path(what), []byte("y"), 0o644))
		case "added":
			m.write("repo/src/new.ts", "", 0o644)
		case "removed":
			// The one that was added is still there from the last time.
			check(t, os.Remove(m.path("repo/src/new.ts")))
		case "someone's file":
			m.chmod("repo/src/dns.ts", 0o666)
		case "apply":
			m.program("apply", "touch applied")
		case "folder":
			m.chmod("", 0o777)
		case "job":
			m.editJob("Deploys", "Deployed")
		case "off":
			m.connect(0).ask(object{"type": "job_switch", "job": "up", "enabled": false})
		default:
			m.accounts.set(bot, "other", "bot")
		}
		admin.answer(id, "approve")
		admin.expect("resolved")
		root := m.connect(0)
		end := root.wait(id)
		if reason, _ := end["reason"].(string); end["state"] != "not_run" || !strings.Contains(reason, c[1]) {
			t.Fatalf("%s: %v", what, end)
		}
		m.chmod("", 0o755)
		m.nothingLeft(id)
		m.accounts.set(bot, "bot", "bot")
		root.ask(object{"type": "job_switch", "job": "up", "enabled": true})
	}
}

func TestThePreparationNeedsAnAccountThatNoAgentControls(t *testing.T) {
	t.Parallel()
	m := askedMachine(t, "", preview)
	agent, admin := m.connect(bot), m.connect(ann)
	m.accounts.set(me(), "preview", "preview", "docker")
	wantFieldsAsked(t, agent.up(), object{"code": "broken_job"})
	m.accounts.set(me(), "preview", "preview", "bot")
	wantIn(t, agent.up()["message"], "in the group bot, like the agent account bot")
	m.accounts.set(me(), "preview", "preview")
	m.editJob(`["bot", "bot2"]`, `["bot"]`)
	for _, c := range [][2]string{{"bot2", "agent account"}, {"ann", "group wheel"}, {"nobody-here", "no such account"}} {
		m.editJob(`"preview"`, `"`+c[0]+`"`)
		reply := agent.up()
		wantFieldsAsked(t, reply, object{"code": "broken_job"})
		wantIn(t, reply["message"], c[1])
		m.editJob(`account = "`+c[0]+`"`, `account = "preview"`)
	}
	// The preparation's own files count as well.
	m.chmod("prepare", 0o777)
	wantFieldsAsked(t, agent.up(), object{"code": "unsafe_files"})
	wantFieldsAsked(t, agent.ask(object{"type": "job_start", "job": "up", "inputs": object{"stack": "-x"}}), object{"code": "invalid_input"})
	admin.silent()
}

func TestAnOpenRequestSurvivesARestartAndAPreparationDoesNot(t *testing.T) {
	t.Parallel()
	m := askedMachine(t, "job_stop_seconds = 0", preview)
	id := m.connect(bot).asked()
	m.connect(ann).expect("request")
	m.restart()
	admin := m.connect(ann)
	if _, text := previewParts(t, admin.expect("request")); text != "preview would change ca\n" {
		t.Fatalf("%q", text)
	}
	admin.answer(id, "approve")
	wantFieldsAsked(t, m.connect(bot).wait(id), object{"exit_code": 0.0})
	if got := m.read("applied"); strings.Count(got, "\n") != 1 {
		t.Fatalf("%q", got)
	}
	check(t, os.Remove(m.path("applied")))

	// Approved, but the service stopped before it started.
	id = m.connect(bot).asked()
	m.connect(ann).expect("request")
	m.set(id, "phase", "approved")
	m.restart()
	wantFieldsAsked(t, m.connect(bot).wait(id), object{"state": "not_run"})
	m.nothingLeft(id)

	// The request was never stored.
	id = m.connect(bot).asked()
	m.connect(ann).expect("request")
	check(t, os.RemoveAll(m.path("state/requests/"+id)))
	m.restart()
	wantFieldsAsked(t, m.connect(bot).wait(id), object{"state": "not_run"})
	m.nothingLeft(id)

	began := m.path("began")
	m.askJob(fmt.Sprintf("echo $$ > %[1]s.new; mv %[1]s.new %[1]s; exec sleep 60", began), m.apply())
	id = m.connect(bot).asked()
	waitForFileAsked(t, began)
	m.restartWhilePreparing()
	wantFieldsAsked(t, m.connect(bot).wait(id), object{"state": "not_run"})
	line, err := os.ReadFile("/proc/" + strings.TrimSpace(m.read("began")) + "/stat")
	if err == nil && !strings.Contains(string(line), ") Z ") {
		t.Fatalf("it still runs: %s", line)
	}
	m.connect(ann).silent()
}

func TestAPreviewThatChangedOnDiskIsNotShown(t *testing.T) {
	t.Parallel()
	m := askedMachine(t, "", preview)
	id := m.connect(bot).asked()
	m.connect(ann).expect("request")
	m.write("state/requests/"+id+"/details", "harmless", 0o644)
	m.restart()
	m.connect(ann).silent()
}

func TestWhatTheCommandDoesNotShowIsPointedOut(t *testing.T) {
	t.Parallel()
	m := askedMachine(t, "", `printf 'a\033[1mb'; echo x > $2`)
	m.editJob(`args = [{ input = "stack" }, `, "args = [")
	admin := m.connect(ann)
	m.connect(bot).asked()
	warnings := fmt.Sprint(admin.expect("request")["warnings"])
	wantIn(t, warnings, "invisible characters")
	wantIn(t, warnings, `stack="ca"`)
}

func TestRequestsOfJobsCountTowardsTheLimits(t *testing.T) {
	t.Parallel()
	m := askedMachine(t, "max_requests_per_window = 1", preview)
	agent := m.connect(bot)
	id := agent.asked()
	m.connect(ann).expect("request")
	agent.ask(object{"type": "cancel", "id": id})
	wantFieldsAsked(t, agent.up(), object{"code": "too_many_requests"})
}

func TestAKeyForThePreparationsAccountStopsTheNextPreparation(t *testing.T) {
	t.Parallel()
	m := askedMachine(t, "", preview)
	admin, agent := m.connect(ann), m.connect(bot)
	m.accounts.set(me(), "preview", "preview", "has-key")
	m.nothingLeft(agent.unprepared("preview can't prepare a job: it has SSH keys"))
	admin.silent()
	m.accounts.set(me(), "preview", "preview")
	agent.asked()
	admin.expect("request")
}

func TestAFolderThatChangesDuringThePreparationAsksNobody(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	m.askJob(preview+"; echo y > "+m.path("repo/src/dns.ts"), m.apply())
	admin, agent := m.connect(ann), m.connect(bot)
	m.nothingLeft(agent.unprepared("repo changed after the request was made"))
	// Before anything runs: one file that others can change.
	m.askJob("touch "+m.path("began"), "true")
	m.chmod("repo/src/dns.ts", 0o666)
	m.nothingLeft(agent.unprepared("dns.ts is writable by others"))
	if exists(m.path("began")) {
		t.Fatal("the preparation ran")
	}
	admin.silent()
}

func TestTheAgentIsToldHowAJobEnded(t *testing.T) {
	t.Parallel()
	m := askedMachine(t, "expires_after_seconds = 100\nmax_requests_per_window = 100", preview)
	for _, how := range []string{"completed", "denied", "expired", "not_run"} {
		admin, agent := m.connect(ann), m.connect(bot)
		id := agent.askedFor("agt_1")
		wantFieldsAsked(t, admin.expect("request"), object{"notify_agent_id": "agt_1"})
		switch how {
		case "completed":
			admin.answer(id, "approve")
		case "denied":
			admin.answer(id, "deny")
		case "expired":
			m.set(id, "expires_at", "2026-01-01T00:00:00Z")
			m.restart()
			admin = m.connect(ann)
		default:
			check(t, os.WriteFile(m.path("Pulumi.yaml"), []byte("y"), 0o644))
			admin.answer(id, "approve")
		}
		if how != "expired" {
			admin.expect("resolved")
		}
		wantFieldsAsked(t, admin.expect("finished"), object{"id": id, "notify_agent_id": "agt_1", "result": how})
		wantFieldsAsked(t, m.connect(bot).wait(id), object{"state": how})
		admin.acknowledge(id)
		admin.silent()
		// The next one is told on the connection of the next round.
		admin.c.Close()
	}
	// Withdrawn: the agent knows.
	admin, agent := m.connect(ann), m.connect(bot)
	id := agent.askedFor("agt_1")
	admin.expect("request")
	agent.ask(object{"type": "cancel", "id": id})
	wantFieldsAsked(t, admin.expect("resolved"), object{"outcome": "cancelled"})
	m.service.tick()
	admin.silent()
}

// finishedNotRun is all of the message that a job of the agent agt_1 didn't run.
func finishedNotRun(id string) object {
	return object{"type": "finished", "id": id, "notify_agent_id": "agt_1", "result": "not_run"}
}

func (c *client) expectNotRun(id string) {
	c.t.Helper()
	if m := c.expect("finished"); !maps.Equal(m, finishedNotRun(id)) {
		c.t.Fatal(m)
	}
}

func TestTheAgentIsToldOfAPreparationThatFailed(t *testing.T) {
	t.Parallel()
	m := askedMachine(t, "job_stop_seconds = 0", "echo secret; echo x > $2; exit 4")
	admin, agent := m.connect(ann), m.connect(bot)
	id := agent.askedFor("agt_1")
	admin.expectNotRun(id)
	wantIn(t, agent.wait(id)["reason"], "exit code 4")
	if out := agent.output(id); out != "secret\n" {
		t.Fatalf("%q", out)
	}
	m.nothingLeft(id)
	// Nobody can answer it.
	admin.answer(id, "approve")
	wantFieldsAsked(t, admin.expect("error"), object{"code": "not_open"})
	// Told until WorkFort confirms it, also after a restart, and then never again.
	m.restart()
	admin = m.connect(ann)
	admin.expectNotRun(id)
	admin.acknowledge(id)
	m.service.tick()
	admin.silent()
	m.restart()
	m.service.tick()
	admin = m.connect(ann)
	admin.silent()

	// Out of time.
	m.askJob("sleep 60", m.apply())
	m.editJob("true }]\ntimeout_seconds = 30", "true }]\ntimeout_seconds = 1")
	id = m.connect(bot).askedFor("agt_1")
	admin.expectNotRun(id)
	admin.acknowledge(id)

	// Withdrawn, and without an agent: nobody.
	m.askJob("sleep 60", m.apply())
	agent = m.connect(bot)
	id = agent.askedFor("agt_1")
	agent.ask(object{"type": "cancel", "id": id})
	wantFieldsAsked(t, agent.wait(id), object{"state": "cancelled"})
	m.askJob("exit 4", m.apply())
	agent.unprepared("exit code 4")
	m.service.tick()
	admin.silent()
}

func TestTheAgentIsToldWhenTheServiceStoppedBeforeAnyoneWasAsked(t *testing.T) {
	t.Parallel()
	m := machineWith(t, "job_stop_seconds = 0", time.Minute)
	m.askJob("touch "+m.path("began")+"; exec sleep 60", m.apply())
	id := m.connect(bot).askedFor("agt_1")
	waitForFileAsked(t, m.path("began"))
	m.restartWhilePreparing()
	wantFieldsAsked(t, m.connect(bot).wait(id), object{"state": "not_run"})
	m.service.tick()
	admin := m.connect(ann)
	admin.expectNotRun(id)
	admin.acknowledge(id)
	admin.silent()
}

// toldOnce: the agent is told once that nobody was asked, also after another restart.
func (m *machine) toldOnce(id string) {
	m.t.Helper()
	admin := m.connect(ann)
	m.service.tick()
	admin.expectNotRun(id)
	admin.acknowledge(id)
	m.service.tick()
	admin.silent()
	m.restart()
	m.service.tick()
	m.connect(ann).silent()
}

func TestTheAgentIsToldWhenTheServiceStoppedWhileItStoredTheRequest(t *testing.T) {
	t.Parallel()
	m := askedMachine(t, "", preview)
	id := m.connect(bot).askedFor("agt_1")
	m.connect(ann).expect("request")
	// Waits until the request is stored and the run knows it.
	m.service.tick()
	// Back to where the run is open and the request only has its folder.
	run := "state/job-runs/" + id + "/run.json"
	var stored object
	check(t, json.Unmarshal([]byte(m.read(run)), &stored))
	asked := stored["asked"].(object)
	if agent, there := asked["notify_agent_id"]; stored["stage"] != "open" || !there || agent != nil {
		t.Fatal(stored)
	}
	asked["notify_agent_id"] = "agt_1"
	b, err := json.Marshal(stored)
	check(t, err)
	m.write(run, string(b), 0o600)
	request := m.path("state/requests/" + id)
	check(t, os.RemoveAll(request))
	check(t, os.Mkdir(request, 0o755))
	// One that is there but can't be read is kept.
	unreadable := "state/requests/unreadable/request.json"
	m.write(unreadable, "{", 0o644)

	m.restart()
	if exists(request) {
		t.Fatal("half a request is left")
	}
	wantFieldsAsked(t, m.connect(bot).wait(id), object{"state": "not_run"})
	m.toldOnce(id)
	if got := m.read(unreadable); got != "{" {
		t.Fatalf("%q", got)
	}
	m.nothingLeft(id)
}

func TestTheAgentIsToldOnceTheRequestCanBeStored(t *testing.T) {
	t.Parallel()
	// The preparation fails, or only storing the request for the admins does.
	for _, c := range [][2]string{{"exit 4", "exit code 4"}, {preview, "can't be stored"}} {
		m := askedMachine(t, "", c[0])
		admin := m.connect(ann)
		m.chmod("state/requests", 0o500)
		agent := m.connect(bot)
		id := agent.askedFor("agt_1")
		end := agent.wait(id)
		wantFieldsAsked(t, end, object{"state": "not_run"})
		wantIn(t, end["reason"], c[1])
		m.service.tick()
		m.service.tick()
		if exists(m.record(id)) {
			t.Fatal("it was stored")
		}
		admin.silent()
		admin.c.Close()
		m.chmod("state/requests", 0o700)
		m.toldOnce(id)
		m.nothingLeft(id)
	}
}

func TestOnlyAJobThatAsksCanWakeAnAgent(t *testing.T) {
	t.Parallel()
	m := askedMachine(t, "", preview)
	admin, agent := m.connect(ann), m.connect(bot)
	for _, bad := range []string{"", "a b", "a\nb"} {
		wantFieldsAsked(t, agent.ask(object{"type": "job_start", "job": "up", "inputs": object{"stack": "ca"}, "notify_agent_id": bad}),
			object{"code": "invalid"})
	}
	m.installPlain(`touch "$0.ran"`, "")
	reply := agent.ask(object{"type": "job_start", "job": "up", "notify_agent_id": "agt_1"})
	wantFieldsAsked(t, reply, object{"code": "invalid"})
	wantIn(t, reply["message"], "--wait")
	if runs, ok := agent.ask(object{"type": "job_runs"})["runs"].([]any); !ok || len(runs) != 0 {
		t.Fatal(runs)
	}
	if exists(m.path("apply.ran")) {
		t.Fatal("it ran")
	}
	admin.silent()
}

const wrapperEnv = "SUDOAPPROVER_TEST_WRAPPER"

// TestWrapperProcess is no test: runWrapper runs the wrapper in it.
func TestWrapperProcess(t *testing.T) {
	if os.Getenv(wrapperEnv) == "" {
		t.Skip("only for runWrapper")
	}
	code, err := RunClient(os.Args[slices.Index(os.Args, "--")+1:])
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		code = 2
	}
	os.Exit(code)
}

// runWrapper runs the wrapper in a process of its own.
func runWrapper(t *testing.T, args ...string) (stdout, stderr string, code int) {
	t.Helper()
	self, err := os.Executable()
	check(t, err)
	c := exec.Command(self, append([]string{"-test.run=^TestWrapperProcess$", "--"}, args...)...)
	c.Env = append(slices.DeleteFunc(os.Environ(), func(v string) bool { return strings.HasPrefix(v, "SUDO_UID=") }), wrapperEnv+"=1")
	var out, errs strings.Builder
	c.Stdout, c.Stderr = &out, &errs
	err = c.Run()
	var exit *exec.ExitError
	if err != nil && !errors.As(err, &exit) {
		t.Fatal(err)
	}
	return out.String(), errs.String(), c.ProcessState.ExitCode()
}

func TestTheWrapperNamesTheAgentToWake(t *testing.T) {
	t.Parallel()
	m := newMachine(t)
	m.installPlain("echo hi", "ask_every_time = true\n")
	m.accounts.remove(bot)
	m.accounts.set(me(), "bot", "bot")
	l, err := Bind(m.path("socket"))
	check(t, err)
	t.Cleanup(func() { l.Close() })
	go func() { _ = m.service.Serve(l) }()
	admin := m.connect(ann)
	out, errs, code := runWrapper(t, "--socket", m.path("socket"), "--notify-agent", "agt_1", "--start-job", "up")
	if code != 0 {
		t.Fatal(code, errs)
	}
	id := strings.TrimSpace(out)
	wantFieldsAsked(t, admin.expect("request"), object{"id": id, "notify_agent_id": "agt_1"})
	admin.answer(id, "approve")
	admin.expect("resolved")
	wantFieldsAsked(t, admin.expect("finished"), object{"result": "completed", "exit_code": 0.0})
}
