// SPDX-License-Identifier: Apache-2.0

package apps

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/local/stack"
	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// Persistent agents after an update of Local WorkFort.
//
// Flow creates an agent's container from the image it is set to use, and replaces
// an outdated container only when it is stopped. So an agent that runs during an
// update would stay on the old image. After the update this stops each such agent
// through Flow and has Hive wake it again. Flow keeps the agent's volumes, so its
// workspace and history stay.
//
// The rules are those of Hive's own restart: a held agent is never stopped, a
// sleeping one stays asleep, and after a stop only the start is repeated.

const (
	// LabelAgent is on every persistent agent's container, with its Hive ID.
	LabelAgent = "dev.workfort.agent"

	startAttempts = 3
	startRetry    = 2 * time.Second
)

// AgentControl is what a restart needs from Flow and Hive.
type AgentControl interface {
	// Held says whether the agent has an open hold.
	Held(ctx context.Context, agent string) (bool, error)
	// Stop stops the agent. The answer says whether it ran; nil if Flow didn't say.
	Stop(ctx context.Context, agent string) (*bool, error)
	// Start starts the agent, in a new container if its old one is outdated.
	Start(ctx context.Context, agent string) error
}

// Restart is what became of an agent on an outdated image.
type Restart struct {
	Restarted bool
	// Asleep: it went to sleep meanwhile. Its next wake brings the new image.
	Asleep bool
	// Warning is a message for the user: not restarted, or not known to run again.
	Warning string
}

// OutdatedAgents returns the IDs of the running agents among containers whose
// container isn't on one of images, the references that agents should run.
func OutdatedAgents(ctx context.Context, engine stack.Engine, images []string, containers []stack.ContainerSummary) ([]string, error) {
	var ids []string
	for _, image := range images {
		id, err := engine.ImageID(ctx, image)
		if err != nil {
			return nil, err
		}
		if id != "" {
			ids = append(ids, id)
		}
	}
	var out []string
	for _, c := range containers {
		agent := c.Labels[LabelAgent]
		if agent == "" || c.State != "running" {
			continue
		}
		current := slices.Contains(ids, c.ImageID)
		if c.ImageID == "" {
			current = slices.Contains(images, c.Image)
		}
		if !current {
			out = append(out, agent)
		}
	}
	return out, nil
}

// RestartAgent restarts one running agent, so that it gets a container of the
// new image.
func RestartAgent(ctx context.Context, control AgentControl, agent string) Restart {
	return restartAgent(ctx, control, agent, startRetry)
}

func restartAgent(ctx context.Context, control AgentControl, agent string, retry time.Duration) Restart {
	warn := func(format string, args ...any) Restart { return Restart{Warning: fmt.Sprintf(format, args...)} }
	old := fmt.Sprintf("The agent %s still runs the previous version", agent)
	held, err := control.Held(ctx, agent)
	if err != nil {
		return warn("%s: %v", old, err)
	}
	if held {
		return warn("%s, because it is on hold. Restart it after the hold is released", old)
	}
	ran, err := control.Stop(ctx, agent)
	if err != nil {
		return warn("The agent %s could not be restarted; check whether it runs: %v", agent, err)
	}
	if ran == nil {
		return warn("The agent %s was stopped, but Workflows didn't say whether it was running. Wake it if you need it", agent)
	}
	if !*ran {
		return Restart{Asleep: true}
	}
	// Never stopped again: a second stop would say that it didn't run.
	for attempt := 1; ; attempt++ {
		err := control.Start(ctx, agent)
		if err == nil {
			return Restart{Restarted: true}
		}
		if attempt < startAttempts {
			slog.Warn("start of an agent failed", "agent", agent, "attempt", attempt, "error", err)
			if sleep(ctx, retry) == nil {
				continue
			}
		}
		return warn("The agent %s is stopped and could not be started again: %v", agent, err)
	}
}

// sleep waits for d, or returns the error of a context that ends first.
func sleep(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return ctx.Err()
	case <-ctx.Done():
		return ctx.Err()
	}
}

// AgentServices is [AgentControl] through the APIs of the local Flow and Hive.
type AgentServices struct {
	HTTP             *http.Client
	FlowURL, HiveURL string
	// Bearer gives a fresh token of the Local WorkFort's user.
	Bearer func(ctx context.Context) (string, error)
}

// call sends a request and returns the answer, or an error that says why not.
func (s *AgentServices) call(ctx context.Context, method, base, path string, body []byte, timeout time.Duration) ([]byte, error) {
	token, err := s.Bearer(ctx)
	if err != nil {
		return nil, err
	}
	status, answer, err := send(ctx, s.HTTP, token, method, base, path, body, timeout)
	if err != nil {
		return nil, err
	}
	if succeeded(status) {
		return answer, nil
	}
	why := reason(answer)
	if why == "" {
		why = "no reason given"
	}
	return nil, fmt.Errorf("%s (HTTP %d)", why, status)
}

// Held implements [AgentControl].
func (s *AgentServices) Held(ctx context.Context, agent string) (bool, error) {
	const what = "Workflows could not say whether it is on hold"
	if err := checkedAgent(agent); err != nil {
		return false, err
	}
	answer, err := s.call(ctx, http.MethodGet, s.FlowURL, "/v1/holds?target=agent:"+agent+"&active=true", nil, requestTimeout)
	if err != nil {
		return false, fmt.Errorf("%s: %w", what, err)
	}
	active, err := wire.ActiveHold(answer)
	if err != nil {
		return false, fmt.Errorf("%s: %w", what, err)
	}
	if active == nil {
		return false, errors.New(what)
	}
	return *active, nil
}

// Stop implements [AgentControl].
func (s *AgentServices) Stop(ctx context.Context, agent string) (*bool, error) {
	if err := checkedAgent(agent); err != nil {
		return nil, err
	}
	body, err := wire.StopAgent(agent)
	if err != nil {
		return nil, err
	}
	answer, err := s.call(ctx, http.MethodPost, s.FlowURL, "/v1/runtime/agents/"+agent+"/stop", body, stopTimeout)
	if err != nil {
		return nil, fmt.Errorf("Workflows did not stop it: %w", err)
	}
	return wire.StoppedAgent(answer)
}

// Start implements [AgentControl].
func (s *AgentServices) Start(ctx context.Context, agent string) error {
	if err := checkedAgent(agent); err != nil {
		return err
	}
	body, err := wire.WakeAgent("Local WorkFort was updated", "")
	if err != nil {
		return err
	}
	answer, err := s.call(ctx, http.MethodPost, s.HiveURL, "/v1/agents/"+agent+"/wake", body, wakeTimeout)
	if err != nil {
		return err
	}
	st, err := wire.WokenAgent(answer)
	if err != nil {
		return err
	}
	if st != "waking" && st != "already_running" {
		return fmt.Errorf("Teams answered %q", st)
	}
	return nil
}
