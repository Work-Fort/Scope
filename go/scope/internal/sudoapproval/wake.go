// SPDX-License-Identifier: Apache-2.0

package sudoapproval

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"slices"
	"strings"
)

// Which agent to wake is only a claim by whoever made the request, so the text is fixed:
// the request's ID, the machine and the result, nothing an agent wrote. The woken agent
// reads the output on the machine with its own account.

// passOn wakes the agent and confirms to the service, in that order. When the wake can't
// get through now, the service repeats the message and this runs again.
func (h *hub) passOn(ctx context.Context, p Port, f *finishedFrame) {
	switch h.nextWake(f.ID) {
	case wakeWait:
		return
	case wakeConfirm:
		h.confirm(f.ID)
		return
	}
	host, _ := os.Hostname() // the service runs on this machine too
	var refused string
	body, err := encode(wakeRequest(f, host))
	if err != nil {
		refused = err.Error()
	} else if p == nil {
		slog.Info("sudo approvals: no wake yet: not signed in to a fort with Flow", "id", f.ID)
		h.wakeFailed(f.ID)
		return
	} else {
		status, _, err := p.Call(ctx, flowService, http.MethodPost, "/v1/wakes", body)
		var later bool
		if refused, later = outcome(status); err != nil || later {
			slog.Info("sudo approvals: no wake yet", "id", f.ID, "status", status, "err", err)
			h.wakeFailed(f.ID)
			return
		}
	}
	if refused == "" {
		h.wakeDone(f.ID, nil)
		return
	}
	slog.Warn("sudo approvals: an agent isn't woken", "id", f.ID, "why", refused)
	h.wakeDone(f.ID, &notice{ID: f.ID, Result: wakeResult(f), Why: refused})
}

func wakeResult(f *finishedFrame) string {
	if slices.Contains([]string{"completed", "denied", "expired", "not_run"}, f.Result) {
		return f.Result
	}
	return "unknown"
}

func wakeRequest(f *finishedFrame, host string) *createWake {
	clean := func(s string) string {
		s = strings.Map(func(c rune) rune {
			if c < 0x80 && plain(string(c)) || c == '.' {
				return c
			}
			return -1
		}, s)
		return s[:min(len(s), 128)]
	}
	return &createWake{AgentID: f.NotifyAgentID, Name: "Sudo request ended", Reason: "sudo_request",
		Prompt: fmt.Sprintf("Your sudo request has ended.\nRequest: %s\nMachine: %s\nResult: %s", clean(f.ID), clean(host), wakeResult(f))}
}

// outcome: refused says why trying again won't help. Neither: Flow took it.
func outcome(status int) (refused string, later bool) {
	switch {
	case status >= 200 && status < 300:
		return "", false
	case status == 401, status == 408, status == 425, status == 429:
		return "", true // signed out, slow or busy: that passes
	case status == 403:
		return "you may not wake this agent", false
	case status == 404:
		return "Workflows doesn't know this agent", false
	case status >= 400 && status < 500:
		return fmt.Sprintf("Workflows refused it (error %d)", status), false
	}
	return "", true
}
