// SPDX-License-Identifier: Apache-2.0

package apps

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/local/stack"
	"github.com/Work-Fort/Scope/go/scope/internal/local/stack/stacktest"
	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

type fakeControl struct {
	held        bool
	ran         *bool
	startErrors []string
	calls       []string
}

func (c *fakeControl) Held(_ context.Context, agent string) (bool, error) {
	c.calls = append(c.calls, "held "+agent)
	return c.held, nil
}

func (c *fakeControl) Stop(_ context.Context, agent string) (*bool, error) {
	c.calls = append(c.calls, "stop "+agent)
	return c.ran, nil
}

func (c *fakeControl) Start(_ context.Context, agent string) error {
	c.calls = append(c.calls, "start "+agent)
	if len(c.startErrors) == 0 {
		return nil
	}
	err := errors.New(c.startErrors[0])
	c.startErrors = c.startErrors[1:]
	return err
}

func TestRestartsAgentsByTheRules(t *testing.T) {
	yes, no := true, false
	for name, tc := range map[string]struct {
		control fakeControl
		want    Restart
		warning string
		calls   string
	}{
		"running":            {fakeControl{ran: &yes}, Restart{Restarted: true}, "", "held a,stop a,start a"},
		"only start repeats": {fakeControl{ran: &yes, startErrors: []string{"busy"}}, Restart{Restarted: true}, "", "held a,stop a,start a,start a"},
		"stays down": {fakeControl{ran: &yes, startErrors: []string{"x", "x", "no provider", "x"}}, Restart{},
			"The agent a is stopped and could not be started again: no provider", "held a,stop a,start a,start a,start a"},
		"held":        {fakeControl{held: true, ran: &yes}, Restart{}, "because it is on hold", "held a"},
		"asleep":      {fakeControl{ran: &no}, Restart{Asleep: true}, "", "held a,stop a"},
		"unconfirmed": {fakeControl{}, Restart{}, "didn't say", "held a,stop a"},
	} {
		got := restartAgent(t.Context(), &tc.control, "a", 0)
		if !strings.Contains(got.Warning, tc.warning) || (tc.warning == "") != (got.Warning == "") {
			t.Errorf("%s: warning %q", name, got.Warning)
		}
		if got.Warning = ""; got != tc.want || strings.Join(tc.control.calls, ",") != tc.calls {
			t.Errorf("%s: %+v after %v", name, got, tc.control.calls)
		}
	}
}

func TestFindsRunningAgentsOnOtherImages(t *testing.T) {
	e := stacktest.New()
	e.With(func(s *stacktest.State) { s.Pulled = []string{"new"} })
	c := func(agent, state, image, id string) stack.ContainerSummary {
		return stack.ContainerSummary{State: state, Image: image, ImageID: id, Labels: map[string]string{LabelAgent: agent}}
	}
	got := must[[]string](t)(OutdatedAgents(t.Context(), e, []string{"new", "not-pulled"}, []stack.ContainerSummary{
		c("current", "running", "new", "sha256:new"), c("old", "running", "new", "sha256:old"),
		c("asleep", "exited", "old", "sha256:old"), c("no-id", "running", "old", ""), c("no-id-new", "running", "new", ""),
		{State: "running", Image: "old"},
	}))
	if !slices.Equal(got, []string{"old", "no-id"}) {
		t.Errorf("%v", got)
	}
}

func answer(w http.ResponseWriter, status int, body string) {
	w.WriteHeader(status)
	_, _ = io.WriteString(w, body)
}

func TestTheServicesAreCalledAsTheUser(t *testing.T) {
	var seen []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer tok" {
			t.Error("no token")
		}
		call := r.Method + " " + r.URL.String()
		seen = append(seen, call)
		switch {
		case strings.HasPrefix(call, "GET /v1/holds"):
			answer(w, 200, `{"active": false}`)
		case strings.HasSuffix(call, "/stop"):
			answer(w, 200, `{"status": "stopped", "agent_id": "a-1", "was_running": true, "new_field": 1}`)
		case strings.Contains(call, "/a-1/"):
			answer(w, 202, `{"status": "waking"}`)
		case strings.Contains(call, "/moved/"):
			http.Redirect(w, r, "/elsewhere", http.StatusTemporaryRedirect)
		default:
			answer(w, 409, `{"status": "held", "error": "on hold"}`)
		}
	}))
	defer srv.Close()
	s := &AgentServices{
		HTTP: srv.Client(), FlowURL: srv.URL, HiveURL: srv.URL + "/",
		Bearer: func(context.Context) (string, error) { return "tok", nil },
	}
	if got := restartAgent(t.Context(), s, "a-1", 0); !got.Restarted {
		t.Errorf("%+v", got)
	}
	want := []string{"GET /v1/holds?target=agent:a-1&active=true", "POST /v1/runtime/agents/a-1/stop", "POST /v1/agents/a-1/wake"}
	if !slices.Equal(seen, want) {
		t.Errorf("%v", seen)
	}
	wantError(t, s.Start(t.Context(), "b"), "on hold (HTTP 409)")
	wantError(t, s.Start(t.Context(), "moved"), "(HTTP 307)")
	_, err := s.Stop(t.Context(), "../x")
	wantError(t, err, "is not an agent ID")
	if len(seen) != 5 {
		t.Errorf("%v", seen)
	}
}

// fakeHive has the parts of Hive that the bootstrap uses.
type fakeHive struct {
	*httptest.Server
	mu         sync.Mutex
	writes     []string
	agent      string
	roles      string
	team       string
	running    bool
	wakeStatus int
	wakeAnswer string
}

func newHive(t *testing.T) *fakeHive {
	h := &fakeHive{
		roles: `[{"ID": "rl_other", "Name": "dev", "builtin": false},
			{"ID": "rl_onb", "Name": "onboarding", "builtin": true, "builtin_version": 1, "ParentID": null}]`,
		team: "tm_local",
	}
	h.Server = httptest.NewServer(http.HandlerFunc(h.serve))
	t.Cleanup(h.Close)
	return h
}

func (h *fakeHive) serve(w http.ResponseWriter, r *http.Request) {
	h.mu.Lock()
	defer h.mu.Unlock()
	body, _ := io.ReadAll(r.Body)
	call := r.Method + " " + r.URL.Path
	if r.Method != http.MethodGet {
		h.writes = append(h.writes, strings.Replace(call, "/v1/agents/local-worker-onboarding", "~", 1)+" "+string(body))
	}
	if r.Header.Get("Authorization") != "Bearer jwt-1" {
		answer(w, 401, `{}`)
		return
	}
	switch strings.Replace(call, "/v1/agents/local-worker-onboarding", "~", 1) {
	case "GET /v1/roles":
		answer(w, 200, h.roles)
	case "GET /v1/catalog/sign-in-settings":
		answer(w, 200, `{"default_keeper": "", "local_worker_team_id": "`+h.team+`"}`)
	case "POST /v1/agents":
		if h.agent != "" {
			answer(w, 409, `{"status": 409, "detail": "already exists"}`)
			return
		}
		h.agent = `{"ID": "local-worker-onboarding", "roles": []}`
		answer(w, 201, h.agent)
	case "GET ~":
		answer(w, 200, h.agent)
	case "PUT ~/roles":
		var in struct{ Roles []wire.AgentRole }
		_ = json.Unmarshal(body, &in)
		var out []map[string]any
		for _, role := range in.Roles {
			out = append(out, map[string]any{"RoleID": role.RoleID, "Priority": role.Priority})
		}
		b, _ := json.Marshal(map[string]any{"roles": out})
		h.agent = string(b)
		answer(w, 200, "[]")
	case "PUT ~/profile", "PUT ~/wake-spec":
		answer(w, 200, "{}")
	case "POST ~/wake":
		switch {
		case h.wakeStatus != 0:
			answer(w, h.wakeStatus, h.wakeAnswer)
		case h.running:
			answer(w, 200, `{"status": "already_running"}`)
		default:
			h.running = true
			answer(w, 202, `{"status": "waking"}`)
		}
	default:
		answer(w, 404, `{"detail": "no such route"}`)
	}
}

func (h *fakeHive) run(t *testing.T, profile *AgentProfile) (*OnboardingAgent, error) {
	h.writes = nil
	return bootstrapOnboarding(t.Context(), h.Client(), h.URL, "jwt-1", profile)
}

func (h *fakeHive) wantWrites(t *testing.T, want ...string) {
	t.Helper()
	if !slices.Equal(h.writes, want) {
		t.Errorf("got  %s\nwant %s", strings.Join(h.writes, "\n     "), strings.Join(want, "\n     "))
	}
}

const (
	createCall = `POST /v1/agents {"id":"local-worker-onboarding","name":"Onboarding","team_id":"tm_local"}`
	// Sizing only: no env, credentials, image or Nexus node.
	wakeSpecCall = `PUT ~/wake-spec {"cores":1,"memory_gib":2}`
)

func TestCreatesAndWakesTheOnboardingAgent(t *testing.T) {
	h := newHive(t)
	model := "some-model"
	got := must[*OnboardingAgent](t)(h.run(t, &AgentProfile{Account: "anthropic", Model: &model}))
	if *got != (OnboardingAgent{"local-worker-onboarding", true, "waking"}) {
		t.Errorf("%+v", got)
	}
	wake := h.writes[len(h.writes)-1]
	var sent map[string]string
	if err := json.Unmarshal([]byte(strings.TrimPrefix(wake, "POST ~/wake ")), &sent); err != nil ||
		len(sent) != 2 || sent["reason"] != "first-run onboarding" || sent["channel"] != "general" {
		t.Errorf("%s", wake)
	}
	h.wantWrites(t, createCall, `PUT ~/roles {"roles":[{"role_id":"rl_onb","priority":0}]}`,
		`PUT ~/profile {"account":"anthropic","model":"some-model"}`, wakeSpecCall, wake)

	// Repeating it keeps the agent, and only completes it.
	again := must[*OnboardingAgent](t)(h.run(t, nil))
	if again.Created || again.Status != "already_running" {
		t.Errorf("%+v", again)
	}
	h.wantWrites(t, createCall, wakeSpecCall, wake)
}

func TestKeepsTheOtherRolesOfAnExistingAgent(t *testing.T) {
	h := newHive(t)
	h.agent = `{"roles": [{"RoleID": "rl_other", "Priority": 3}]}`
	must[*OnboardingAgent](t)(h.run(t, nil))
	if want := `PUT ~/roles {"roles":[{"role_id":"rl_other","priority":3},{"role_id":"rl_onb","priority":0}]}`; h.writes[1] != want {
		t.Error(h.writes[1])
	}
}

func TestARefusedWakeIsReportedAndCanBeRetried(t *testing.T) {
	h := newHive(t)
	h.wakeStatus, h.wakeAnswer = 422, `{"status": "not_wakeable", "error": "no agent provider"}`
	_, err := h.run(t, nil)
	if err == nil || err.Error() != "starting the onboarding agent: no agent provider (Teams answered 422)" {
		t.Error(err)
	}
	h.wakeStatus = 0
	if got := must[*OnboardingAgent](t)(h.run(t, nil)); got.Created || got.Status != "waking" {
		t.Errorf("%+v", got)
	}
}

func TestNothingIsCreatedWithoutTheBuiltinRoleOrTheWorkerTeam(t *testing.T) {
	h := newHive(t)
	// An operator's own role of that name is not Hive's.
	h.roles = `[{"ID": "rl_x", "Name": "onboarding", "builtin": false}]`
	_, err := h.run(t, nil)
	wantError(t, err, "no built-in onboarding role")
	h.wantWrites(t)

	h = newHive(t)
	h.team = ""
	_, err = h.run(t, nil)
	wantError(t, err, "no local worker team")
	h.wantWrites(t)
}
