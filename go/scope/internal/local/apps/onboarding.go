// SPDX-License-Identifier: Apache-2.0

package apps

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

const (
	// onboardingID is the first-run agent's ID and its identity on every service.
	// The local seed policies grant agents their rights by the `local-worker-`
	// prefix: under any other name it could not read its own role in Hive.
	onboardingID   = "local-worker-onboarding"
	onboardingName = "Onboarding"
	// onboardingRole is Hive's built-in role; what the agent says is defined there.
	onboardingRole = "onboarding"
	// One core, because engines refuse more than the host has.
	onboardingCores     = 1
	onboardingMemoryGiB = 2
)

// AgentProfile is the Hive worker profile to run the agent with: names only,
// never secrets.
type AgentProfile struct {
	// Account is an existing Hive provider account.
	Account string  `json:"account"`
	Preset  *string `json:"preset,omitempty"`
	Model   *string `json:"model,omitempty"`
}

// OnboardingAgent is the answer of local_bootstrap_onboarding_agent.
type OnboardingAgent struct {
	AgentID string `json:"agent_id"`
	// Created is false when the agent was registered before.
	Created bool `json:"created"`
	// Status is `waking` or `already_running`.
	Status string `json:"status"`
}

type hive struct {
	client      *http.Client
	base, token string
}

type hiveAnswer struct {
	status int
	body   []byte
}

func (h hive) send(ctx context.Context, method, path string, body []byte, timeout time.Duration) (hiveAnswer, error) {
	status, answer, err := send(ctx, h.client, h.token, method, h.base, path, body, timeout)
	if err != nil {
		return hiveAnswer{}, fmt.Errorf("Teams could not be reached: %w", err)
	}
	return hiveAnswer{status, answer}, nil
}

// do sends body as JSON and wants a success; what says what it is for.
func (h hive) do(ctx context.Context, method, path string, body any, what string) error {
	data, err := json.Marshal(body)
	if err != nil {
		return err
	}
	a, err := h.send(ctx, method, path, data, requestTimeout)
	if err != nil {
		return err
	}
	return a.check(what)
}

// read gets path and hands the answer to decode.
func (h hive) read(ctx context.Context, path, what string, decode func([]byte) error) error {
	a, err := h.send(ctx, http.MethodGet, path, nil, requestTimeout)
	if err != nil {
		return err
	}
	return a.decode(what, decode)
}

func (a hiveAnswer) check(what string) error {
	if succeeded(a.status) {
		return nil
	}
	if d := reason(a.body); d != "" {
		return fmt.Errorf("%s: %s (Teams answered %d)", what, d, a.status)
	}
	return fmt.Errorf("%s: Teams answered %d", what, a.status)
}

func (a hiveAnswer) decode(what string, decode func([]byte) error) error {
	if err := a.check(what); err != nil {
		return err
	}
	if err := decode(a.body); err != nil {
		return fmt.Errorf("%s: unexpected answer from Teams: %w", what, err)
	}
	return nil
}

// bootstrapOnboarding registers the onboarding agent in the Hive at hiveURL, as
// the user whose token is given, and wakes it. Safe to repeat: an agent that
// exists is kept and only completed, so a run that failed halfway can be run
// again. Without profile the agent uses the local worker team's default.
func bootstrapOnboarding(ctx context.Context, client *http.Client, hiveURL, token string, profile *AgentProfile) (*OnboardingAgent, error) {
	h := hive{client, hiveURL, token}
	const agent = "/v1/agents/" + onboardingID

	// Looked up first, so that a Hive without the role gets no agent.
	roleID := ""
	err := h.read(ctx, "/v1/roles", "reading the roles", func(b []byte) (err error) {
		roleID, err = wire.BuiltinRole(b, onboardingRole)
		return err
	})
	if err != nil {
		return nil, err
	}
	if roleID == "" {
		return nil, errors.New("Teams has no built-in onboarding role; update Local WorkFort")
	}

	// Proto has no type for these settings yet.
	var settings struct {
		Team string `json:"local_worker_team_id"`
	}
	err = h.read(ctx, "/v1/catalog/sign-in-settings", "reading the local worker team",
		func(b []byte) error { return json.Unmarshal(b, &settings) })
	if err != nil {
		return nil, err
	}
	if settings.Team == "" {
		return nil, errors.New("Teams has no local worker team; it does not run in local mode")
	}

	body, err := json.Marshal(map[string]string{"id": onboardingID, "name": onboardingName, "team_id": settings.Team})
	if err != nil {
		return nil, err
	}
	res, err := h.send(ctx, http.MethodPost, "/v1/agents", body, requestTimeout)
	if err != nil {
		return nil, err
	}
	created := res.status != http.StatusConflict
	if created {
		if err := res.check("creating the onboarding agent"); err != nil {
			return nil, err
		}
	}

	if err := h.assignRole(ctx, agent, roleID); err != nil {
		return nil, err
	}
	if profile != nil {
		if err := h.do(ctx, http.MethodPut, agent+"/profile", profile, "setting the onboarding agent's provider"); err != nil {
			return nil, err
		}
	}

	// Everything else (image, provider sign-in, keys, volumes, restart policy) is
	// Flow's to choose.
	spec, err := wire.WakeSpec(onboardingCores, onboardingMemoryGiB)
	if err != nil {
		return nil, err
	}
	if err := h.do(ctx, http.MethodPut, agent+"/wake-spec", json.RawMessage(spec), "saving how to start the onboarding agent"); err != nil {
		return nil, err
	}

	wake, err := wire.WakeAgent("first-run onboarding", "general")
	if err != nil {
		return nil, err
	}
	res, err = h.send(ctx, http.MethodPost, agent+"/wake", wake, wakeTimeout)
	if err != nil {
		return nil, err
	}
	status := ""
	if err := res.decode("starting the onboarding agent", func(b []byte) (err error) {
		status, err = wire.WokenAgent(b)
		return err
	}); err != nil {
		return nil, err
	}
	if status == "" {
		return nil, errors.New("starting the onboarding agent: the answer from Teams has no status")
	}
	return &OnboardingAgent{AgentID: onboardingID, Created: created, Status: status}, nil
}

// assignRole adds the role to those the agent has. Hive assigns roles
// separately, and the request replaces all of them.
func (h hive) assignRole(ctx context.Context, agent, roleID string) error {
	var roles []wire.AgentRole
	if err := h.read(ctx, agent, "reading the onboarding agent", func(b []byte) (err error) {
		roles, err = wire.AgentRoles(b)
		return err
	}); err != nil {
		return err
	}
	if slices.ContainsFunc(roles, func(r wire.AgentRole) bool { return r.RoleID == roleID }) {
		return nil
	}
	roles = append(roles, wire.AgentRole{RoleID: roleID})
	return h.do(ctx, http.MethodPut, agent+"/roles", map[string]any{"roles": roles}, "assigning the onboarding role")
}
