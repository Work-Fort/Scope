// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// Answers signed by approvers' devices, through a made-up Flow that follows the workflow of
// FlowTemplate and, like the real one, checks no signature.

const (
	remoteOn = `
[remote]
machine_id = "web-1"
flow_url = "https://flow.example"
flow_instance = "ins_1"
token_file = "/etc/token"
`
	remoteOnly     = "local_approval = false" + remoteOn
	remoteBusy     = "max_requests_per_window = 100" + remoteOn
	remoteExpiring = "expires_after_seconds = 1" + remoteOn
)

type fakeItem struct {
	step      string
	fields    map[string]string
	files     []attachment
	fileBytes [][]byte
	answers   []flowAnswer
}

type flowWake struct{ agent, step string }

// fakeFlow holds its lock during each call only; tests lock it to look or to change things.
type fakeFlow struct {
	t  *testing.T
	mu sync.Mutex
	// broken is a call that fails each time.
	broken string
	items  []*fakeItem
	down   bool
	// unlisted leaves every item out of the list of open ones.
	unlisted bool
	// fail breaks the connection at the next call of this name: before Flow does it, or only
	// before it answers (failDone).
	fail     string
	failDone bool
	wakes    []flowWake        // Agents woken by the rule.
	moves    map[string]string // The transitions: key to step.
	writes   int               // Calls that wrote a job's fields.
}

var errFakeBroken = unavailable(errors.New("connection reset"))

func newFakeFlow(m *machine) *fakeFlow {
	m.t.Helper()
	b, err := FlowTemplate(m.service.config.Remote, "role-1")
	check(m.t, err)
	var made struct {
		Template struct {
			Transitions []struct {
				Key string `json:"key"`
				To  string `json:"to_step_id"`
			} `json:"transitions"`
		} `json:"template"`
		Rules []struct {
			When string `json:"when"`
		} `json:"rules"`
	}
	check(m.t, json.Unmarshal(b, &made))
	// The rule of the template, which this can't evaluate.
	if !strings.HasPrefix(made.Rules[0].When, `to_step in ["completed","denied","expired","not_run"] &&`) {
		m.t.Fatal(made.Rules[0].When)
	}
	f := &fakeFlow{t: m.t, moves: map[string]string{}}
	for _, t := range made.Template.Transitions {
		f.moves[t.Key] = strings.TrimPrefix(t.To, "stp_sudo_web-1_")
	}
	return f
}

// on is one call to Flow, which may be away or break off.
func (f *fakeFlow) on(name string, do func() error) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.down || f.broken == name {
		return errFakeBroken
	}
	fails := f.fail == name
	if fails {
		f.fail = ""
		if !f.failDone {
			return errFakeBroken
		}
	}
	err := do()
	if fails {
		return errFakeBroken
	}
	return err
}

func (f *fakeFlow) with(do func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	do()
}

func (f *fakeFlow) breakAt(call string, done bool) {
	f.with(func() { f.fail, f.failDone = call, done })
}

func (f *fakeFlow) setDown(down bool) { f.with(func() { f.down = down }) }

func (f *fakeFlow) at(id string) *fakeItem {
	n, err := strconv.Atoi(strings.TrimPrefix(id, "wi_"))
	if err != nil || n >= len(f.items) {
		return nil
	}
	return f.items[n]
}

func (f *fakeFlow) enter(i *fakeItem, step string) {
	i.step = step
	if agent := i.fields["notify_agent_id"]; agent != "" && slices.Contains([]string{"completed", "denied", "expired", "not_run"}, step) {
		f.wakes = append(f.wakes, flowWake{agent, step})
	}
}

func (f *fakeFlow) steps(want ...string) {
	f.t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	got := []string{}
	for _, i := range f.items {
		got = append(got, i.step)
	}
	if !slices.Equal(got, want) {
		f.t.Fatalf("steps are %v, want %v", got, want)
	}
}

// woken fails unless agent-1 was woken in exactly these steps.
func (f *fakeFlow) woken(steps ...string) {
	f.t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	want := []flowWake{}
	for _, s := range steps {
		want = append(want, flowWake{"agent-1", s})
	}
	if !slices.Equal(f.wakes, want) {
		f.t.Fatalf("woken: %v, want %v", f.wakes, want)
	}
}

// shown is the request that an approver sees at the gate.
func (f *fakeFlow) shown(n int) []byte {
	f.t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	i := f.items[n]
	if i.step != "waiting" || len(i.files) != 1 || i.fields["request_sha256"] != sha(i.fileBytes[0]) {
		f.t.Fatalf("not shown right: %+v", i)
	}
	return i.fileBytes[0]
}

// decide: whatever an approver sends, Flow moves the item out of the gate.
func (f *fakeFlow) decide(n int, decision string, signature *wire.ApprovalSignature) {
	f.t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	i := f.items[n]
	if i.step != "waiting" {
		f.t.Fatalf("item %d is at %s", n, i.step)
	}
	i.answers = append(i.answers, flowAnswer{fmt.Sprintf("apr_%d", len(i.answers)), decision, signature})
	i.step = "refused"
	if decision == "approved" {
		i.step = "approved"
	}
}

func fakeView(n int, i *fakeItem) flowItem {
	return flowItem{id: fmt.Sprintf("wi_%d", n), step: i.step, machineID: i.fields["machine_id"],
		requestID: i.fields["request_id"], requestSHA256: i.fields["request_sha256"],
		lastRefusal: i.fields[fieldRefusal], jobName: i.fields[fieldJobName]}
}

func (f *fakeFlow) openItems() (found []flowItem, err error) {
	err = f.on("openItems", func() error {
		for n, i := range f.items {
			if !f.unlisted && slices.Contains(openSteps, i.step) {
				found = append(found, fakeView(n, i))
			}
		}
		return nil
	})
	return found, err
}

func (f *fakeFlow) item(id string) (found *flowItem, err error) {
	err = f.on("item", func() error {
		if i := f.at(id); i != nil {
			v := fakeView(slices.Index(f.items, i), i)
			found = &v
		}
		return nil
	})
	return found, err
}

func (f *fakeFlow) create(n newItem) (id string, err error) {
	err = f.on("create", func() error {
		f.items = append(f.items, &fakeItem{step: "draft", fields: maps.Clone(n.fields)})
		id = fmt.Sprintf("wi_%d", len(f.items)-1)
		return nil
	})
	return id, err
}

func (f *fakeFlow) attachments(item string) (found []attachment, err error) {
	err = f.on("attachments", func() error { found = slices.Clone(f.at(item).files); return nil })
	return found, err
}

func (f *fakeFlow) attach(item, name string, data []byte) error {
	return f.on("attach", func() error {
		i := f.at(item)
		i.files = append(i.files, attachment{name, int64(len(data))})
		i.fileBytes = append(i.fileBytes, slices.Clone(data))
		return nil
	})
}

func (f *fakeFlow) setFields(item string, fields map[string]string) error {
	return f.on("setFields", func() error {
		f.writes++
		maps.Copy(f.at(item).fields, fields)
		return nil
	})
}

func (f *fakeFlow) jobItems() (found []jobItem, err error) {
	err = f.on("jobItems", func() error {
		for n, i := range f.items {
			if name := i.fields[fieldJobName]; name != "" && (i.step == "draft" || i.step == jobStep) {
				found = append(found, jobItem{id: fmt.Sprintf("wi_%d", n), step: i.step, machineID: i.fields["machine_id"],
					jobName: name, state: i.fields[fieldState], runs: i.fields[fieldRuns], off: i.fields[fieldOff],
					offSeen: i.fields[fieldOffSeen], offRefused: i.fields[fieldOffRefused]})
			}
		}
		return nil
	})
	return found, err
}

func (f *fakeFlow) transition(item, key, reason string) error {
	return f.on("transition", func() error {
		i := f.at(item)
		to, known := f.moves[key]
		if !known || !strings.HasPrefix(key, i.step+"_") {
			return &flowRefusal{422, fmt.Sprintf("no %s from %s", key, i.step)}
		}
		// Leaving a gate takes an approval, or a reason to close.
		if i.step == "waiting" && (to == "approved" || to == "refused" || reason == "") {
			return &flowRefusal{422, "the gate needs an approval"}
		}
		f.enter(i, to)
		return nil
	})
}

func (f *fakeFlow) lastAnswer(item string) (last flowAnswer, err error) {
	err = f.on("lastAnswer", func() error {
		if a := f.at(item).answers; len(a) > 0 {
			last = a[len(a)-1]
		}
		return nil
	})
	return last, err
}

func newTestKey(t *testing.T) *signingKey {
	t.Helper()
	b, err := generateKey()
	check(t, err)
	k, err := signingKeyFrom(b)
	check(t, err)
	return k
}

func signObject(t *testing.T, k *signingKey, statement object) *wire.ApprovalSignature {
	t.Helper()
	b, err := json.Marshal(statement)
	check(t, err)
	signature, err := k.sign(b)
	check(t, err)
	return &wire.ApprovalSignature{KeyId: k.id, Algorithm: algorithm, Statement: b, Signature: signature}
}

func parseObject(t *testing.T, b []byte) (o object) {
	t.Helper()
	check(t, json.Unmarshal(b, &o))
	return o
}

// deviceSigns is what a device signs: for this request, unless change makes it another one.
func deviceSigns(t *testing.T, k *signingKey, request []byte, decision string, change func(object)) *wire.ApprovalSignature {
	t.Helper()
	r := parseObject(t, request)
	s := object{"version": 1, "purpose": "workfort-remote-approval", "machine_id": r["machine_id"],
		"request_id": r["id"], "request_sha256": sha(request), "decision": decision}
	if change != nil {
		change(s)
	}
	return signObject(t, k, s)
}

// remoteSetup is a server with one enrolled device, of ann.
type remoteSetup struct {
	t       *testing.T
	m       *machine
	flow    *fakeFlow
	devices *Devices
	phone   *signingKey
	program string
}

func newRemote(t *testing.T, extra string) *remoteSetup {
	t.Helper()
	m := machineWith(t, extra, time.Minute)
	s := &remoteSetup{t: t, m: m, flow: newFakeFlow(m), devices: NewDevices(m.path("state"), me()), phone: newTestKey(t)}
	_, err := s.devices.Add("ann", s.phone.public, "ann")
	check(t, err)
	s.program = m.program("tool", "echo x >> "+m.path("count"))
	return s
}

func (s *remoteSetup) submit() string {
	s.t.Helper()
	return s.m.connect(bot).submitWith(object{"argv": []string{s.program}, "notify_agent_id": "agent-1"})
}

func (s *remoteSetup) sync() {
	s.t.Helper()
	// Until nothing is left to do; what a running command changes comes later.
	for range 4 {
		check(s.t, s.m.service.reconcile(s.flow))
	}
}

func (s *remoteSetup) fails() {
	s.t.Helper()
	if s.m.service.reconcile(s.flow) == nil {
		s.t.Fatal("no error")
	}
}

func (s *remoteSetup) approve(n int, k *signingKey) {
	s.t.Helper()
	s.flow.decide(n, "approved", deviceSigns(s.t, k, s.flow.shown(n), "approve", nil))
	s.sync()
}

func (s *remoteSetup) is(id, state string) {
	s.t.Helper()
	if got := s.m.connect(bot).state(id); got != state {
		s.t.Fatalf("the request is %s, want %s", got, state)
	}
}

func (s *remoteSetup) ran(times int) {
	s.t.Helper()
	b, _ := os.ReadFile(s.m.path("count"))
	if n := strings.Count(string(b), "\n"); n != times {
		s.t.Fatalf("it ran %d times, want %d", n, times)
	}
}

func (s *remoteSetup) ends(id, state string) object {
	s.t.Helper()
	status := s.m.connect(bot).wait(id)
	// The status of a job's request is that of its run, which ends a moment before the request
	// does. Flow hears of the request.
	if r, no := s.m.service.wait(bot, id, 10*time.Second); no != nil || !r.ended() {
		s.t.Fatalf("the request hasn't ended: %+v, %v", r, no)
	}
	s.sync()
	wantFields(s.t, status, object{"state": state})
	return status
}

// askedAgain: the answer didn't count, nothing ran, and approvers can answer again.
func (s *remoteSetup) askedAgain(id, why string) {
	s.t.Helper()
	s.is(id, "open")
	s.ran(0)
	s.flow.steps("waiting")
	if said := s.flow.items[0].fields[fieldRefusal]; !strings.Contains(said, why) {
		s.t.Fatalf("%q should have %q", said, why)
	}
}

// wantFields compares some fields of a message. nil: it isn't there.
func wantFields(t *testing.T, got, want object) {
	t.Helper()
	b, err := json.Marshal(want)
	check(t, err)
	for name, value := range parseObject(t, b) {
		if !reflect.DeepEqual(got[name], value) {
			t.Fatalf("%s is %v, want %v, in %v", name, got[name], value, got)
		}
	}
}

func TestRemoteApprovalRunsTheCommandOnce(t *testing.T) {
	s := newRemote(t, remoteOnly)
	id := s.submit()
	s.sync()
	wantFields(t, parseObject(t, s.flow.shown(0)), object{"version": 1, "machine_id": "web-1", "id": id,
		"argv": []string{s.program}, "host": "pc", "requester": "bot"})
	s.approve(0, s.phone)
	wantFields(t, s.ends(id, "completed"), object{"answered_by": "ann", "exit_code": 0})
	s.ran(1)
	s.flow.steps("completed")
	s.flow.woken("completed")
}

func TestRemoteDenialRunsNothing(t *testing.T) {
	s := newRemote(t, remoteOn)
	id := s.submit()
	s.sync()
	s.flow.decide(0, "rejected", deviceSigns(t, s.phone, s.flow.shown(0), "deny", nil))
	s.sync()
	s.ends(id, "denied")
	s.ran(0)
	s.flow.steps("denied")
	s.flow.woken("denied")
}

// TestRemoteBadAnswers sends one answer that must not count, for either decision, and then a
// valid one, which must.
func TestRemoteBadAnswers(t *testing.T) {
	type bad func(s *remoteSetup, request []byte, decision string) *wire.ApprovalSignature
	changed := func(name string, value any) bad {
		return func(s *remoteSetup, request []byte, decision string) *wire.ApprovalSignature {
			return deviceSigns(s.t, s.phone, request, decision, func(o object) { o[name] = value })
		}
	}
	const notValid = "the signature is not valid"
	for _, c := range []struct {
		name, why string
		bad       bad
	}{
		{"another key under the enrolled name", notValid, func(s *remoteSetup, request []byte, decision string) *wire.ApprovalSignature {
			a := deviceSigns(s.t, newTestKey(s.t), request, decision, nil)
			a.KeyId = s.phone.id
			return a
		}},
		{"other bytes", notValid, func(s *remoteSetup, request []byte, decision string) *wire.ApprovalSignature {
			a := deviceSigns(s.t, s.phone, request, decision, nil)
			a.Statement = append(a.Statement, ' ')
			return a
		}},
		{"algorithm", notValid, func(s *remoteSetup, request []byte, decision string) *wire.ApprovalSignature {
			a := deviceSigns(s.t, s.phone, request, decision, nil)
			a.Algorithm = "none"
			return a
		}},
		{"unsigned", "no signature", func(*remoteSetup, []byte, string) *wire.ApprovalSignature { return nil }},
		{"unknown device", "not on this machine's list", func(s *remoteSetup, request []byte, decision string) *wire.ApprovalSignature {
			return deviceSigns(s.t, newTestKey(s.t), request, decision, nil)
		}},
		{"machine", "another machine", changed("machine_id", "web-2")},
		{"request", "another request", changed("request_id", "other")},
		{"hash", "differs", changed("request_sha256", sha([]byte("other")))},
		{"purpose", "not an answer", changed("purpose", "workfort-remote-job")},
		{"version", "not an answer", changed("version", 2)},
		{"spelling", "neither", changed("decision", "Approve")},
		{"no decision", "neither", changed("decision", "")},
		{"the other way round", "differs from the one given in Flow", func(s *remoteSetup, request []byte, decision string) *wire.ApprovalSignature {
			other := map[string]string{"deny": "approve", "approve": "deny"}[decision]
			return deviceSigns(s.t, s.phone, request, other, nil)
		}},
		{"a job's off", "not an answer", func(s *remoteSetup, request []byte, _ string) *wire.ApprovalSignature {
			r := parseObject(s.t, request)
			return signObject(s.t, s.phone, object{"version": 1, "purpose": "workfort-remote-job-disable",
				"machine_id": r["machine_id"], "job_name": "deploy", "nonce": r["id"]})
		}},
	} {
		for signedAs, sentAs := range map[string]string{"approve": "approved", "deny": "rejected"} {
			t.Run(c.name+" "+signedAs, func(t *testing.T) {
				t.Parallel()
				s := newRemote(t, remoteOn)
				id := s.submit()
				s.sync()
				s.flow.decide(0, sentAs, c.bad(s, s.flow.shown(0), signedAs))
				s.sync()
				s.askedAgain(id, c.why)
				s.approve(0, s.phone)
				s.ends(id, "completed")
				s.ran(1)
				s.flow.steps("completed")
			})
		}
	}
}

func TestRemoteReplayedAnswer(t *testing.T) {
	s := newRemote(t, remoteOn)
	first := s.submit()
	s.sync()
	old := deviceSigns(t, s.phone, s.flow.shown(0), "approve", nil)
	s.flow.decide(0, "approved", old)
	s.sync()
	s.ends(first, "completed")
	s.ran(1)
	// The same command again: another request.
	second := s.submit()
	if first == second {
		t.Fatal("the same request")
	}
	s.sync()
	s.flow.decide(1, "approved", old)
	s.sync()
	s.is(second, "open")
	s.ran(1)
	s.flow.steps("completed", "waiting")
}

func TestRemoteRequestChangedInFlow(t *testing.T) {
	s := newRemote(t, remoteOn)
	id := s.submit()
	s.sync()
	// Flow shows the approver something harmless, and a hash that fits it.
	request := parseObject(t, s.flow.shown(0))
	request["argv"] = []string{"/usr/bin/true"}
	changed, err := json.Marshal(request)
	check(t, err)
	s.flow.decide(0, "approved", deviceSigns(t, s.phone, changed, "approve", nil))
	s.sync()
	s.askedAgain(id, "differs from the one made here")
}

func TestRemoteRemovedDevice(t *testing.T) {
	s := newRemote(t, remoteOn)
	id := s.submit()
	s.sync()
	_, err := s.devices.Remove(s.phone.id, "ann")
	check(t, err)
	s.approve(0, s.phone)
	s.askedAgain(id, "not on this machine's list")
}

func TestRemoteFormerAdmin(t *testing.T) {
	s := newRemote(t, remoteOn)
	id := s.submit()
	s.sync()
	s.m.accounts.set(ann, "ann", "ann")
	s.approve(0, s.phone)
	s.askedAgain(id, "not an admin")
	// Nor does one whose account is gone.
	s.m.accounts.remove(ann)
	s.approve(0, s.phone)
	s.askedAgain(id, "not an admin")
}

// TestRemoteDamagedDeviceList: what can't be checked counts neither way.
func TestRemoteDamagedDeviceList(t *testing.T) {
	s := newRemote(t, remoteOn)
	id := s.submit()
	s.sync()
	s.flow.decide(0, "approved", deviceSigns(t, s.phone, s.flow.shown(0), "approve", nil))
	list := s.m.path("state/devices.json")
	good := s.m.read("state/devices.json")
	for name, damage := range map[string]func(){
		"writable":  func() { check(t, os.Chmod(list, 0o666)) },
		"key":       func() { s.m.write("state/devices.json", strings.Replace(good, `"MFk`, `"MFj`, 1), 0o600) },
		"unknown":   func() { s.m.write("state/devices.json", strings.Replace(good, `"user"`, `"x": 1, "user"`, 1), 0o600) },
		"truncated": func() { s.m.write("state/devices.json", good[:len(good)/2], 0o600) },
	} {
		damage()
		if err := s.m.service.reconcile(s.flow); !isRefusal(err) {
			t.Fatalf("%s: %v", name, err)
		}
		s.is(id, "open")
		s.ran(0)
		s.m.write("state/devices.json", good, 0o600)
	}
	s.sync()
	s.ends(id, "completed")
	s.ran(1)
}

func TestRemoteThreeInvalidAnswers(t *testing.T) {
	s := newRemote(t, remoteOn)
	admin := s.m.connect(ann)
	id := s.submit()
	admin.expect("request")
	s.sync()
	for n := 1; n <= 3; n++ {
		s.flow.decide(0, "approved", deviceSigns(t, newTestKey(t), s.flow.shown(0), "approve", nil))
		if n == 2 {
			// Stopped between judging the answer and asking again: counted once.
			s.flow.breakAt("transition", false)
			s.fails()
			s.m.restart()
			admin = s.m.connect(ann)
			admin.expect("request")
		}
		s.sync()
	}
	if reason, _ := s.ends(id, "not_run")["reason"].(string); !strings.Contains(reason, "not valid") {
		t.Fatal(reason)
	}
	s.ran(0)
	s.flow.steps("not_run")
	s.flow.woken("not_run")
	// It can't be answered here either any more, and Flow has told the agent.
	wantFields(t, admin.expect("resolved"), object{"outcome": "not_run"})
	admin.answer(id, "approve")
	wantFields(t, admin.expect("error"), object{"code": "not_open"})
	admin.silent()
}

// askedInFlow is a job that asks every time, waiting in Flow.
func askedInFlow(t *testing.T, extra string) (*remoteSetup, string) {
	t.Helper()
	s := newRemote(t, extra)
	s.m.askJob(preview, s.m.apply())
	c := s.m.connect(bot)
	id := c.askedFor("agent-1")
	for began := time.Now(); c.state(id) == "preparing"; time.Sleep(10 * time.Millisecond) {
		if time.Since(began) > 10*time.Second {
			t.Fatal("never prepared")
		}
	}
	s.sync()
	request := parseObject(t, s.flow.shown(0))
	if request["id"] != id || request["inline_approve"] == true {
		t.Fatal(request)
	}
	plan, err := os.ReadFile(s.m.plan(id))
	check(t, err)
	if sum, text := previewParts(t, request); text != "preview would change ca\n" || sum != sha(plan) {
		t.Fatal(sum, text)
	}
	return s, id
}

func TestRemoteApprovalRunsAJobWithItsPlan(t *testing.T) {
	s, id := askedInFlow(t, remoteOnly)
	s.approve(0, s.phone)
	wantFields(t, s.ends(id, "completed"), object{"answered_by": "ann", "exit_code": 0})
	if got := s.m.read("applied"); got != "root ca preview would change ca\n" {
		t.Fatal(got)
	}
	if exists(s.m.plan(id)) {
		t.Fatal("the plan is left")
	}
	// The request still knows its item, which ended with the run.
	s.flow.steps("completed")
	s.flow.woken("completed")
	r := parseObject(t, []byte(s.m.read("state/requests/"+id+"/request.json")))
	wantFields(t, r["remote"].(object), object{"item": "wi_0", "closed": true})
}

func TestRemoteDenialEndsAJob(t *testing.T) {
	s, id := askedInFlow(t, remoteOnly)
	s.flow.decide(0, "rejected", deviceSigns(t, s.phone, s.flow.shown(0), "deny", nil))
	s.sync()
	s.ends(id, "denied")
	s.m.nothingLeft(id)
	s.flow.steps("denied")
	s.flow.woken("denied")
	s.m.connect(bot).asked() // The job is free again.
}

func TestRemoteThreeInvalidAnswersEndAJob(t *testing.T) {
	s, id := askedInFlow(t, remoteOnly)
	for range 3 {
		if !exists(s.m.plan(id)) {
			t.Fatal("the plan is gone")
		}
		s.flow.decide(0, "approved", deviceSigns(t, newTestKey(t), s.flow.shown(0), "approve", nil))
		s.sync()
	}
	if reason, _ := s.ends(id, "not_run")["reason"].(string); !strings.Contains(reason, "not valid") {
		t.Fatal(reason)
	}
	s.m.nothingLeft(id)
	s.flow.steps("not_run")
	s.flow.woken("not_run")
	s.m.connect(bot).asked()
}

func TestFlowTellsOfAnExpiredJob(t *testing.T) {
	s, id := askedInFlow(t, remoteOnly)
	s.m.set(id, "expires_at", "2026-01-01T00:00:00Z")
	s.m.restart()
	s.m.service.tick()
	s.ends(id, "expired")
	s.flow.steps("expired")
	s.flow.woken("expired")
	s.m.nothingLeft(id)
}

func TestFlowTellsOfAFailedPreparation(t *testing.T) {
	for _, away := range []bool{false, true} {
		s := newRemote(t, remoteOn)
		s.m.askJob("echo out; exit 4", s.m.apply())
		admin, agent := s.m.connect(ann), s.m.connect(bot)
		s.flow.setDown(away)
		id := agent.askedFor("agent-1")
		wantFields(t, agent.wait(id), object{"state": "not_run"})
		s.m.service.tick()
		if err := s.m.service.reconcile(s.flow); (err != nil) != away {
			t.Fatal(away, err)
		}
		s.flow.setDown(false)
		s.sync()
		// Never shown to an approver, and nothing of it is in Flow.
		s.flow.steps("not_run")
		if i := s.flow.items[0]; len(i.files) != 0 || i.fields["request_id"] != id {
			t.Fatal(i)
		}
		s.flow.woken("not_run")
		// Without an agent there is nobody to tell.
		agent.unprepared("exit code 4")
		s.m.service.tick()
		s.sync()
		s.flow.steps("not_run")
		admin.silent()
	}
}

func TestRequestsWaitWhileFlowIsAway(t *testing.T) {
	s := newRemote(t, remoteOnly)
	filed := s.submit()
	s.sync()
	s.flow.setDown(true)
	unfiled := s.m.connect(bot).submit(s.program, "2")
	s.fails()
	for _, id := range []string{filed, unfiled} {
		s.m.set(id, "created_at", time.Now().UTC().Add(-72*time.Hour))
	}
	s.m.restart()
	s.fails()
	s.is(filed, "open")
	s.is(unfiled, "open")
	// Answered just before Flow went away: found on the way back.
	s.flow.decide(0, "approved", deviceSigns(t, s.phone, s.flow.shown(0), "approve", nil))
	s.flow.setDown(false)
	s.sync()
	s.ends(filed, "completed")
	s.flow.steps("completed", "waiting")
	s.approve(1, s.phone)
	s.ends(unfiled, "completed")
	s.ran(2)
}

func TestHalfMadeItems(t *testing.T) {
	for _, call := range []string{"create", "attachments", "attach", "transition"} {
		for _, done := range []bool{false, true} {
			for _, withdraw := range []bool{false, true} {
				t.Run(fmt.Sprintf("%s done=%t withdrawn=%t", call, done, withdraw), func(t *testing.T) {
					s := newRemote(t, remoteOn)
					id := s.submit()
					s.flow.breakAt(call, done)
					s.fails()
					s.m.restart()
					if withdraw {
						s.m.connect(bot).ask(object{"type": "cancel", "id": id})
						s.sync()
						for _, i := range s.flow.items {
							if i.step != "withdrawn" {
								t.Fatal(i.step)
							}
						}
						s.flow.woken()
						return
					}
					s.sync()
					s.flow.steps("waiting")
					s.approve(0, s.phone)
					s.ends(id, "completed")
				})
			}
		}
	}
}

func TestACloseWithoutAnAnswerIsNotRepeated(t *testing.T) {
	s := newRemote(t, remoteOn)
	id := s.submit()
	s.sync()
	s.m.connect(bot).ask(object{"type": "cancel", "id": id})
	s.flow.breakAt("transition", true)
	s.fails()
	s.m.restart()
	s.sync()
	s.flow.steps("withdrawn")
}

func TestLeftoversAreClosed(t *testing.T) {
	s := newRemote(t, remoteOn)
	for _, name := range []string{"web-1", "web-2"} {
		_, err := s.flow.create(newItem{"x", "", map[string]string{"machine_id": name, "request_id": "gone"}})
		check(t, err)
	}
	s.sync()
	s.flow.steps("withdrawn", "draft")
}

// rests fails if the next pass comes at once, and not after a hint or in time.
func (s *remoteSetup) rests() {
	s.t.Helper()
	since := time.Now()
	s.m.service.waitRemoteChange(100 * time.Millisecond)
	if time.Since(since) < 100*time.Millisecond {
		s.t.Fatal("a pass right after the other")
	}
}

func TestAnItemWhoseFieldsWereChanged(t *testing.T) {
	s := newRemote(t, remoteOn)
	id := s.submit()
	s.sync()
	s.flow.with(func() {
		for _, name := range []string{"machine_id", "request_id", "request_sha256"} {
			s.flow.items[0].fields[name] = "other"
		}
	})
	s.m.service.waitRemoteChange(0)
	s.sync()
	s.rests()
	s.flow.steps("waiting") // Neither closed nor filed again.
	request := s.flow.items[0].fileBytes[0]
	// An answer that doesn't count is still sent back, and a valid one counts.
	s.flow.decide(0, "approved", deviceSigns(t, newTestKey(t), request, "approve", nil))
	s.sync()
	s.askedAgain(id, "not on this machine's list")
	s.flow.decide(0, "approved", deviceSigns(t, s.phone, request, "approve", nil))
	s.sync()
	s.ends(id, "completed")
	s.ran(1)
	s.flow.steps("completed")
}

func TestAnOpenItemMissingFromTheList(t *testing.T) {
	s := newRemote(t, remoteOn)
	id := s.submit()
	s.sync()
	s.m.service.waitRemoteChange(0)
	s.flow.with(func() { s.flow.unlisted = true })
	for range 4 {
		if err := s.m.service.reconcile(s.flow); !isRefusal(err) {
			t.Fatal(err)
		}
	}
	s.rests()
	s.is(id, "open")
	s.flow.steps("waiting")
	s.flow.with(func() { s.flow.unlisted = false })
	s.approve(0, s.phone)
	s.ends(id, "completed")
}

func TestAHintEndsThePause(t *testing.T) {
	t.Parallel()
	s := newRemote(t, remoteOn)
	s.m.service.remoteChanged()
	since := time.Now()
	s.m.service.pause(&flowRefusal{422, "no"}, 20*time.Second)
	if took := time.Since(since); took < time.Second || took > 10*time.Second {
		t.Fatal(took)
	}
}

func TestAReasonIsNotedOnce(t *testing.T) {
	s := newRemote(t, remoteOn)
	id := s.submit()
	s.sync()
	s.flow.decide(0, "approved", nil)
	var moves map[string]string
	s.flow.with(func() { moves, s.flow.moves = s.flow.moves, nil })
	s.fails()
	// A second change of the field would break the connection.
	s.flow.breakAt("setFields", false)
	if err := s.m.service.reconcile(s.flow); !isRefusal(err) {
		t.Fatal(err)
	}
	s.flow.with(func() { s.flow.fail, s.flow.moves = "", moves })
	s.sync()
	s.askedAgain(id, "no signature")
}

func TestAnItemClosedBySomeoneElse(t *testing.T) {
	s := newRemote(t, remoteOn)
	id := s.submit()
	for n := range 3 {
		s.sync()
		s.is(id, "open")
		s.flow.with(func() {
			if s.flow.items[n].step != "waiting" {
				t.Fatal(s.flow.items[n].step)
			}
			s.flow.items[n].step = "completed"
		})
	}
	s.sync()
	s.is(id, "not_run")
	s.ran(0)
}

func TestLocalAndRemoteAnswersAtOnce(t *testing.T) {
	s := newRemote(t, remoteBusy)
	winners := map[string]int{}
	for round := range 20 {
		admin := s.m.connect(ann)
		id := s.m.connect(bot).submitWith(object{"argv": []string{s.program, strconv.Itoa(round)}, "notify_agent_id": "a"})
		admin.expect("request")
		s.sync()
		s.flow.decide(round, "approved", deviceSigns(t, s.phone, s.flow.shown(round), "approve", nil))
		// Either side comes first now and then, and often they collide.
		local, remote := time.Duration(40*(round/2))*time.Microsecond, time.Duration(0)
		if round%2 != 0 {
			local, remote = remote, local
		}
		start, done := make(chan struct{}), make(chan error, 1)
		go func() {
			<-start
			time.Sleep(remote)
			done <- s.m.service.reconcile(s.flow)
		}()
		close(start)
		time.Sleep(local)
		admin.answer(id, "approve")
		check(t, <-done)
		wantFields(t, admin.expect("resolved"), object{"outcome": "approved"})
		s.ends(id, "completed")
		s.ran(round + 1)
		var step string
		var woken int
		s.flow.with(func() { step, woken, s.flow.wakes = s.flow.items[round].step, len(s.flow.wakes), nil })
		// Exactly one side wakes the agent.
		switch {
		case step == "answered_locally" && woken == 0:
			admin.expect("finished")
			admin.send(object{"type": "finished_ack", "id": id})
			// Answered after the message before it.
			admin.send(object{"type": "?"})
			admin.expect("error")
		case step == "completed" && woken == 1:
			wantFields(t, admin.expect("error"), object{"code": "not_open"})
			admin.silent()
		default:
			t.Fatal(step, woken)
		}
		winners[step]++
		admin.c.Close() // Or this one is told of the next end.
	}
	t.Logf("who came first: %v", winners)
}

func TestExactlyOneSideWakesTheAgent(t *testing.T) {
	// Answered at the machine: closed at once, while the command still runs.
	s := newRemote(t, remoteOn)
	admin := s.m.connect(ann)
	slow := s.m.program("slow", "sleep 0.5")
	id := s.m.connect(bot).submitWith(object{"argv": []string{slow}, "notify_agent_id": "agent-1"})
	admin.expect("request")
	s.sync()
	admin.answer(id, "approve")
	admin.expect("resolved")
	s.sync()
	s.is(id, "running")
	s.flow.steps("answered_locally")
	wantFields(t, admin.expect("finished"), object{"result": "completed"})
	denied := s.submit()
	admin.expect("request")
	s.sync()
	admin.answer(denied, "deny")
	admin.expect("resolved")
	wantFields(t, admin.expect("finished"), object{"result": "denied"})
	s.sync()
	s.flow.steps("answered_locally", "answered_locally")
	// Withdrawn: nobody.
	id = s.submit()
	admin.expect("request")
	s.sync()
	s.m.connect(bot).ask(object{"type": "cancel", "id": id})
	wantFields(t, admin.expect("resolved"), object{"outcome": "cancelled"})
	s.sync()
	s.flow.steps("answered_locally", "answered_locally", "withdrawn")
	s.flow.woken()
	// Answered by a device: Flow, and the popup here closes.
	id = s.submit()
	admin.expect("request")
	s.sync()
	s.approve(3, s.phone)
	wantFields(t, admin.expect("resolved"), object{"outcome": "approved"})
	s.ends(id, "completed")
	s.flow.woken("completed")
	admin.silent()
}

func TestFlowTellsOfAnExpiredRequest(t *testing.T) {
	for _, away := range []bool{false, true} {
		s := newRemote(t, remoteExpiring)
		admin := s.m.connect(ann)
		s.flow.setDown(away)
		id := s.submit()
		admin.expect("request")
		if err := s.m.service.reconcile(s.flow); (err != nil) != away {
			t.Fatal(away, err)
		}
		time.Sleep(1100 * time.Millisecond)
		s.is(id, "expired")
		s.flow.setDown(false)
		s.sync()
		s.flow.steps("expired")
		s.flow.woken("expired")
		wantFields(t, admin.expect("resolved"), object{"outcome": "expired"})
		admin.silent()
	}
}

func TestRemoteApprovalOfAChangedProgram(t *testing.T) {
	s := newRemote(t, remoteOn)
	id := s.submit()
	s.sync()
	s.m.program("tool", "echo other")
	s.approve(0, s.phone)
	s.ends(id, "not_run")
	s.ran(0)
	s.flow.steps("not_run")
}

func TestLocalApprovalOff(t *testing.T) {
	s := newRemote(t, remoteOnly)
	admin := s.m.connect(ann)
	id := s.submit()
	admin.silent()
	admin.answer(id, "approve")
	wantFields(t, admin.expect("error"), object{"code": "local_approval_off"})
	s.m.connect(ann).silent()
	s.is(id, "open")
	s.ran(0)
}

func TestTurningRemoteApprovalOnAndOff(t *testing.T) {
	m := newMachine(t)
	id := m.connect(bot).submit("true")
	m.extra = remoteOn
	m.restart()
	flow := newFakeFlow(m)
	check(t, m.service.reconcile(flow))
	flow.shown(0)
	m.extra = ""
	m.restart()
	admin := m.connect(ann)
	wantFields(t, admin.expect("request"), object{"id": id})
	admin.answer(id, "approve")
	wantFields(t, m.connect(bot).wait(id), object{"state": "completed"})
}

// Signing at the desktop.

func fieldBytes(t *testing.T, message object, name string) []byte {
	t.Helper()
	text, _ := message[name].(string)
	b, err := base64.StdEncoding.DecodeString(text)
	check(t, err)
	return b
}

func (c *client) sign(request, decision string) object {
	c.t.Helper()
	return c.ask(object{"type": "sign", "request": []byte(request), "decision": decision})
}

func signatureIn(t *testing.T, m object) *wire.ApprovalSignature {
	t.Helper()
	wantFields(t, m, object{"type": "signed", "algorithm": algorithm})
	return &wire.ApprovalSignature{KeyId: m["key_id"].(string), Algorithm: algorithm,
		Statement: fieldBytes(t, m, "statement"), Signature: fieldBytes(t, m, "signature")}
}

const signRequest = `{ "version":1, "machine_id":"web-1","id":"r1","argv":["true"], "new_field": 1 }`

func TestEachAdminSignsWithTheirOwnKey(t *testing.T) {
	m := newMachine(t)
	clients := []*client{m.connect(ann), m.connect(ben)}
	var keys []object
	for _, c := range clients {
		k := c.readAny()
		wantFields(t, k, object{"type": "device_key", "algorithm": algorithm, "key_id": sha(fieldBytes(t, k, "public_key"))})
		keys = append(keys, k)
	}
	if keys[0]["key_id"] == keys[1]["key_id"] {
		t.Fatal("one key for both")
	}
	for n, c := range clients {
		for _, decision := range []string{"approve", "deny"} {
			answer := c.sign(signRequest, decision)
			wantFields(t, answer, object{"id": "r1", "key_id": keys[n]["key_id"]})
			a := signatureIn(t, answer)
			by := func(k object) bool {
				return verify(algorithm, fieldBytes(t, k, "public_key"), a.Statement, a.Signature)
			}
			if !by(keys[n]) || by(keys[1-n]) {
				t.Fatal("signed with another key")
			}
			want := object{"version": 1.0, "purpose": "workfort-remote-approval", "machine_id": "web-1",
				"request_id": "r1", "request_sha256": sha([]byte(signRequest)), "decision": decision}
			if got := parseObject(t, a.Statement); !reflect.DeepEqual(got, want) {
				t.Fatal(got)
			}
		}
	}
	// The keys stay, and only root can read them.
	for _, path := range []string{"state/device-keys", fmt.Sprintf("state/device-keys/%d.json", ann)} {
		i, err := os.Stat(m.path(path))
		check(t, err)
		if i.Mode().Perm()&0o077 != 0 {
			t.Fatal(path, i.Mode())
		}
	}
	m.restart()
	if k := m.connect(ann).readAny(); !reflect.DeepEqual(k, keys[0]) {
		t.Fatal("another key after a restart")
	}
	// Another account that gets the user ID later doesn't get the key.
	m.accounts.set(ann, "eve", "eve", "wheel")
	if k := m.connect(ann).readAny(); k["type"] != "device_key" || k["key_id"] == keys[0]["key_id"] {
		t.Fatal(k)
	}
}

func TestOnlyADecisionOnARequestIsSigned(t *testing.T) {
	m := newMachine(t)
	admin := m.connect(ann)
	for _, c := range []struct {
		request, decision, code string
		id                      any
	}{
		{"no request", "approve", "invalid", nil},
		{"\xff\xfe", "approve", "invalid", nil},
		{"", "approve", "invalid", nil},
		{"{}", "approve", "invalid", nil},
		{`["version", 1]`, "approve", "invalid", nil},
		{`{"version":1,"id":"r1"}`, "approve", "invalid", "r1"},
		{`{"version":2,"id":"r1","machine_id":"m"}`, "approve", "unsupported_version", "r1"},
		{signRequest, "Approve", "invalid_decision", "r1"},
		{signRequest, "", "invalid_decision", "r1"},
	} {
		wantFields(t, admin.sign(c.request, c.decision), object{"type": "error", "code": c.code, "id": c.id})
	}
	wantFields(t, admin.ask(object{"type": "sign", "request": "%%", "decision": "approve"}), object{"code": "invalid", "id": nil})
	wantFields(t, admin.sign(signRequest, "deny"), object{"type": "signed"})
	// Looked up again for each signature.
	m.accounts.set(ann, "ann", "ann")
	wantFields(t, admin.sign(signRequest, "approve"), object{"code": "not_admin", "id": "r1"})
	if got := admin.read(); got != nil {
		t.Fatal(got)
	}
	// Nobody else gets a key or a signature.
	wantFields(t, m.connect(bot).sign(signRequest, "approve"), object{"type": "error"})
	if exists(m.path(fmt.Sprintf("state/device-keys/%d.json", bot))) {
		t.Fatal("a key for bot")
	}
}

// TestADesktopAnswersForAServer: a desktop signs what a server asks, and the server runs it
// once the desktop's key is on its list.
func TestADesktopAnswersForAServer(t *testing.T) {
	desktop, s := newMachine(t), newRemote(t, remoteOnly)
	admin := desktop.connect(ben)
	_, err := s.devices.Add("ben", fieldBytes(t, admin.readAny(), "public_key"), "ben")
	check(t, err)
	// The largest script, with every byte written as six.
	script := fmt.Sprintf("#!/bin/sh\necho x >> %s\nexit\n", s.m.path("count"))
	script += strings.Repeat("\x01", maxScript-len(script))
	id := s.m.connect(bot).submitWith(object{"argv": []string{}, "script": script})
	s.sync()
	answer := admin.sign(string(s.flow.shown(0)), "approve")
	wantFields(t, answer, object{"id": id})
	s.flow.decide(0, "approved", signatureIn(t, answer))
	s.sync()
	wantFields(t, s.ends(id, "completed"), object{"answered_by": "ben"})
	s.ran(1)
}

func TestAChangeWakesTheExchange(t *testing.T) {
	s := newRemote(t, remoteOn)
	s.m.service.waitRemoteChange(0) // Whatever the setup did.
	took := make(chan time.Duration)
	go func() {
		since := time.Now()
		s.m.service.waitRemoteChange(20 * time.Second)
		took <- time.Since(since)
	}()
	time.Sleep(50 * time.Millisecond)
	s.submit()
	if d := <-took; d > 10*time.Second {
		t.Fatal(d)
	}
}

// Fixed jobs.

// flowJob is a server with the job deploy, which bot may start.
type flowJob struct {
	*remoteSetup
	told *told
}

func newFlowJob(t *testing.T, body string) *flowJob {
	t.Helper()
	j := &flowJob{newRemote(t, remoteOnly), newTold()}
	j.m.write("jobs/deploy.toml", fmt.Sprintf(`name = "deploy"
description = "Deploys a service"
executable = %q
args = [{ input = "service" }]
accounts = ["bot"]
timeout_seconds = 30
[inputs.service]
choices = ["web", "chat"]
`, j.m.program("deploy", body)), 0o644)
	j.syncJobs()
	return j
}

func (j *flowJob) syncJobs() {
	j.t.Helper()
	j.sync() // As in Exchange, the requests first.
	for range 3 {
		check(j.t, j.m.service.reconcileJobs(j.flow, j.told))
	}
}

func (j *flowJob) field(name string) (value string) {
	j.flow.with(func() { value = j.flow.items[0].fields[name] })
	return value
}

func (j *flowJob) state() object {
	j.t.Helper()
	return parseObject(j.t, []byte(j.field(fieldState)))
}

func (j *flowJob) runs() (runs []object) {
	j.t.Helper()
	check(j.t, json.Unmarshal([]byte(j.field(fieldRuns)), &runs))
	return runs
}

func (j *flowJob) start(want object) string {
	j.t.Helper()
	reply := j.m.connect(bot).ask(object{"type": "job_start", "job": "deploy", "inputs": object{"service": "web"}})
	wantFields(j.t, reply, want)
	id, _ := reply["id"].(string)
	return id
}

// off is a signed Off for the job as it is now, unless change makes it another.
func (j *flowJob) off(k *signingKey, change func(object)) *wire.ApprovalSignature {
	j.t.Helper()
	s := object{"version": 1, "purpose": "workfort-remote-job-disable", "machine_id": "web-1", "job_name": "deploy",
		"nonce": j.state()["nonce"]}
	if change != nil {
		change(s)
	}
	return signObject(j.t, k, s)
}

func (j *flowJob) putText(text string) {
	j.t.Helper()
	j.flow.with(func() { j.flow.items[0].fields[fieldOff] = text })
	j.syncJobs()
}

func (j *flowJob) put(a *wire.ApprovalSignature) {
	j.t.Helper()
	b, err := wire.Encode(a)
	check(j.t, err)
	j.putText(string(b))
}

// refused: the Off didn't count. The job is on, with the same nonce, and starts.
func (j *flowJob) refused(a *wire.ApprovalSignature, why string) {
	j.t.Helper()
	before := j.state()
	j.put(a)
	if after := j.state(); before["enabled"] != true || !reflect.DeepEqual(before, after) {
		j.t.Fatalf("%s: %v became %v", why, before, after)
	}
	if said := j.field(fieldOffRefused); !strings.Contains(said, why) {
		j.t.Fatalf("%q should have %q", said, why)
	}
	if j.field(fieldOffSeen) != sha([]byte(j.field(fieldOff))) {
		j.t.Fatal("not marked as seen")
	}
	j.m.connect(bot).wait(j.start(object{"type": "job_started"}))
}

func waitForFile(t *testing.T, path string) {
	t.Helper()
	for began := time.Now(); !exists(path); time.Sleep(10 * time.Millisecond) {
		if time.Since(began) > 10*time.Second {
			t.Fatal("no file " + path)
		}
	}
}

func TestFlowShowsAJobAndItsRunsWithoutOutput(t *testing.T) {
	j := newFlowJob(t, "echo a-secret-in-the-output; exit 3")
	j.flow.steps(jobStep)
	wantFields(t, j.state(), object{"machine_id": "web-1", "job_name": "deploy", "enabled": true, "description": "Deploys a service"})
	if runs := j.runs(); len(runs) != 0 {
		t.Fatal(runs)
	}
	id := j.start(object{"type": "job_started"})
	j.m.connect(bot).wait(id)
	j.syncJobs()
	runs := j.runs()
	if len(runs) != 1 || runs[0]["started_at"] == nil || runs[0]["finished_at"] == nil {
		t.Fatal(runs)
	}
	wantFields(t, runs[0], object{"id": id, "requester": "bot", "result": "completed", "exit_code": 3,
		"inputs": []object{{"name": "service", "value": "web"}}})
	if all := fmt.Sprint(j.flow.items[0].fields); strings.Contains(all, "a-secret-in-the-output") {
		t.Fatal(all)
	}
	// Nothing changed, so nothing is written.
	writes := j.flow.writes
	j.syncJobs()
	if j.flow.writes != writes {
		t.Fatal("written again")
	}
}

func TestSignedOffStopsNewStarts(t *testing.T) {
	j := newFlowJob(t, `d=$(dirname "$0"); touch $d/began; while [ ! -e $d/go ]; do sleep 0.02; done`)
	id := j.start(object{"type": "job_started"})
	waitForFile(t, j.m.path("began"))
	j.syncJobs()
	wantFields(t, j.runs()[0], object{"id": id, "result": nil}) // Still running.
	nonce := j.state()["nonce"]
	j.put(j.off(j.phone, nil))
	// ProtoJSON leaves out false.
	if state := j.state(); state["enabled"] != nil || state["nonce"] == nonce || j.field(fieldOffRefused) != "" {
		t.Fatal(state)
	}
	j.start(object{"code": "job_off"})
	j.is(id, "running")
	j.m.write("go", "", 0o644)
	wantFields(t, j.m.connect(bot).wait(id), object{"state": "completed", "exit_code": 0})
	j.syncJobs()
	wantFields(t, j.runs()[0], object{"result": "completed"})
}

func TestAnOldOffNeverCountsAgain(t *testing.T) {
	j := newFlowJob(t, "true")
	off := j.off(j.phone, nil)
	j.put(off)
	j.start(object{"code": "job_off"})
	// Root switches it on, as with an approved request.
	wantFields(t, j.m.connect(0).ask(object{"type": "job_switch", "job": "deploy", "enabled": true}), object{"type": "job_switched"})
	j.syncJobs()
	wantFields(t, j.state(), object{"enabled": true}) // It is still in Flow.
	// Neither for the same service, nor for one that starts again and is told that nobody has
	// dealt with it.
	j.m.restart()
	j.told = newTold()
	j.flow.with(func() { delete(j.flow.items[0].fields, fieldOffSeen) })
	j.refused(off, "switched or changed since")
}

func TestOnlyAnOffForThisJobCounts(t *testing.T) {
	j := newFlowJob(t, "true")
	for _, c := range []struct {
		why, name string
		value     any
	}{
		{"doesn't switch a job off", "purpose", "workfort-remote-approval"},
		{"doesn't switch a job off", "purpose", ""},
		{"doesn't switch a job off", "version", 2},
		{"another machine", "machine_id", "web-2"},
		{"another job", "job_name", "other"},
		{"switched or changed since", "nonce", ""},
		{"switched or changed since", "nonce", "0123"},
	} {
		j.refused(j.off(j.phone, func(o object) { o[c.name] = c.value }), c.why)
	}
	// A real approval of a command.
	j.refused(deviceSigns(t, j.phone, []byte(`{"machine_id":"web-1","id":"r1"}`), "approve", nil), "doesn't switch a job off")
	j.refused(j.off(newTestKey(t), nil), "not on this machine's list")
	forged := j.off(newTestKey(t), nil)
	forged.KeyId = j.phone.id
	j.refused(forged, "the signature is not valid")
	unsigned := j.off(j.phone, nil)
	unsigned.Signature = nil
	j.refused(unsigned, "the signature is not valid")
	j.m.accounts.set(ann, "ann", "ann")
	j.refused(j.off(j.phone, nil), "not an admin")
	j.putText("not even JSON")
	if said := j.field(fieldOffRefused); !strings.Contains(said, "no readable signature") {
		t.Fatal(said)
	}
	wantFields(t, j.state(), object{"enabled": true})
	// And after all of those, a valid one does.
	j.m.accounts.set(ann, "ann", "ann", "wheel")
	j.put(j.off(j.phone, func(o object) { o["extra"] = 1 }))
	wantFields(t, j.state(), object{"enabled": nil})
}

func TestNothingInFlowSwitchesAJobOn(t *testing.T) {
	j := newFlowJob(t, "true")
	j.put(j.off(j.phone, nil))
	real, state := j.field(fieldState), j.state()
	state["enabled"] = true
	b, err := json.Marshal(state)
	check(t, err)
	j.flow.with(func() { j.flow.items[0].fields[fieldState] = string(b) })
	j.syncJobs()
	if j.field(fieldState) != real {
		t.Fatal("not written again")
	}
	j.start(object{"code": "job_off"})
	j.put(j.off(j.phone, func(o object) { o["enabled"] = true }))
	j.start(object{"code": "job_off"})
}

func TestJobItemsAreFinishedAfterABreak(t *testing.T) {
	// Flow breaks off at each call that makes an item.
	for _, call := range []string{"create", "setFields", "transition"} {
		for _, done := range []bool{false, true} {
			j := newFlowJob(t, "true")
			j.flow.with(func() { j.flow.items = nil })
			j.flow.breakAt(call, done)
			if j.m.service.reconcileJobs(j.flow, j.told) == nil {
				t.Fatal("no error")
			}
			j.told = newTold() // The service starts again.
			j.syncJobs()
			j.flow.steps(jobStep)
			wantFields(t, j.state(), object{"enabled": true})
		}
	}
	j := newFlowJob(t, "true")
	check(t, os.Remove(j.m.path("jobs/deploy.toml")))
	j.syncJobs()
	j.flow.steps(jobRemoved)
}

func TestTroubleInFlowNeverKeepsAJobOn(t *testing.T) {
	// Writing another job's item, and everything about requests.
	for _, call := range []string{"setFields", "create", "openItems"} {
		j := newFlowJob(t, "true")
		// Comes before deploy.
		j.m.write("jobs/able.toml", strings.ReplaceAll(j.m.read("jobs/deploy.toml"), `"deploy"`, `"able"`), 0o644)
		off, err := wire.Encode(j.off(j.phone, nil))
		check(t, err)
		j.flow.with(func() { j.flow.items[0].fields[fieldOff], j.flow.broken = string(off), call })
		if j.m.service.pass(j.flow, j.told) == nil {
			t.Fatal("no error")
		}
		j.start(object{"code": "job_off"})
		j.flow.with(func() { j.flow.broken = "" })
		j.syncJobs()
		wantFields(t, j.state(), object{"enabled": nil})
		if said := j.field(fieldOffRefused); said != "" {
			t.Fatal(call, said)
		}
	}
}

func TestAJobThatEndsUnapprovedBlocksNothing(t *testing.T) {
	for how, extra := range map[string]string{"denied": remoteOn, "cancelled": remoteOn, "expired": remoteExpiring} {
		t.Run(how, func(t *testing.T) {
			m := machineWith(t, extra, time.Minute)
			m.askJob(preview, m.apply())
			admin, agent := m.connect(ann), m.connect(bot)
			id := agent.asked()
			wantFields(t, admin.expect("request"), object{"id": id})
			m.service.waitRemoteChange(0)
			switch how {
			case "denied":
				admin.answer(id, "deny")
			case "cancelled":
				agent.send(object{"type": "cancel", "id": id})
			default:
				time.Sleep(1100 * time.Millisecond)
			}
			took := make(chan time.Duration, 1)
			go func() {
				m.service.tick()
				since := time.Now()
				m.service.waitRemoteChange(9 * time.Second)
				took <- time.Since(since)
			}()
			select {
			case d := <-took:
				if d > 5*time.Second {
					t.Fatal("not told")
				}
			case <-time.After(10 * time.Second):
				t.Fatal("it hangs")
			}
			if got := m.connect(bot).state(id); got != how {
				t.Fatal(got)
			}
			m.nothingLeft(id)
			m.connect(bot).asked() // The job is free again.
		})
	}
}

func TestFlowShowsOnlyTheRunsThatStarted(t *testing.T) {
	s := newRemote(t, remoteBusy)
	told := newTold()
	s.m.askJob(fmt.Sprintf("while [ ! -e %q ]; do sleep 0.02; done; %s", s.m.path("go"), preview), s.m.apply())
	admin, agent := s.m.connect(ann), s.m.connect(bot)
	shown := func(want int) (runs []object) {
		t.Helper()
		check(t, s.m.service.reconcileJobs(s.flow, told))
		s.flow.with(func() {
			for _, i := range s.flow.items {
				if i.fields[fieldJobName] != "" {
					check(t, json.Unmarshal([]byte(i.fields[fieldRuns]), &runs))
				}
			}
		})
		if len(runs) != want {
			t.Fatalf("%d runs, want %d: %v", len(runs), want, runs)
		}
		return runs
	}
	id := agent.asked()
	if got := agent.state(id); got != "preparing" {
		t.Fatal(got)
	}
	shown(0) // Being prepared.
	s.m.write("go", "", 0o644)
	admin.expect("request")
	shown(0) // Waits for an answer.
	// So that the two times differ.
	time.Sleep(20 * time.Millisecond)
	admin.answer(id, "approve")
	admin.expect("resolved")
	wantFields(t, agent.wait(id), object{"state": "completed"})
	// More than are shown, so they would push it out.
	for n := range 12 {
		id := agent.asked()
		admin.expect("request")
		if n%2 == 0 {
			admin.answer(id, "deny")
		} else {
			agent.ask(object{"type": "cancel", "id": id})
		}
		admin.expect("resolved")
	}
	run := shown(1)[0]
	wantFields(t, run, object{"id": id, "result": "completed", "exit_code": 0})
	r := parseObject(t, []byte(s.m.read("state/job-runs/"+id+"/run.json")))
	at := func(v any) time.Time {
		text, _ := v.(string)
		when, err := time.Parse(time.RFC3339Nano, text)
		check(t, err)
		return when
	}
	if !at(run["started_at"]).Equal(at(r["began_at"])) || !at(r["began_at"]).After(at(r["started_at"])) {
		t.Fatal(run, r)
	}
}

func TestADesktopSignsAnOffForAServer(t *testing.T) {
	j, desktop := newFlowJob(t, "true"), newMachine(t)
	admin := desktop.connect(ann)
	_, err := j.devices.Add("ann", fieldBytes(t, admin.readAny(), "public_key"), "ann")
	check(t, err)
	nonce := j.state()["nonce"]
	ask := func(job string) object {
		return object{"type": "sign_job_off", "machine_id": "web-1", "job_name": job, "nonce": nonce}
	}
	answer := admin.ask(ask("deploy"))
	wantFields(t, answer, object{"id": nonce})
	j.put(signatureIn(t, answer))
	wantFields(t, j.state(), object{"enabled": nil})
	wantFields(t, admin.ask(ask("")), object{"code": "invalid", "id": nonce})
	// No longer an admin, though still connected.
	desktop.accounts.set(ann, "ann", "ann")
	wantFields(t, admin.ask(ask("deploy")), object{"code": "not_admin"})
}
