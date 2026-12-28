// SPDX-License-Identifier: Apache-2.0

package devicebridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
)

const (
	// maxLoan is Nexus's limit, from now.
	maxLoan = 7 * 24 * time.Hour
	// clockSkew stays free below the limit when an end is sent, because Nexus
	// measures it with its own clock.
	clockSkew = time.Minute
)

var (
	errUnreachable = errors.New("Could not reach the fort. Check the connection, then try again.")                  //nolint:staticcheck // for the user
	errLoanChanged = errors.New("This phone's loan has changed in the meantime. Check who has it, then try again.") //nolint:staticcheck // for the user
)

// leasePath refuses an ID that would change the path.
func leasePath(deviceID string) (string, error) {
	other := func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_' || r == '-')
	}
	if deviceID == "" || strings.ContainsFunc(deviceID, other) {
		return "", errors.New("This phone is not shared with the fort.") //nolint:staticcheck // for the user
	}
	return "/v1/remote-devices/" + deviceID + "/lease", nil
}

// errorDetail is the reason Nexus gave in its JSON error, if any.
func errorDetail(body []byte) string {
	var e struct {
		Detail any `json:"detail"`
	}
	_ = json.Unmarshal(body, &e)
	detail, _ := e.Detail.(string)
	return strings.TrimSpace(detail)
}

// logExcerpt is what a failed answer said, on one line.
func logExcerpt(body []byte) string {
	const maxRunes = 200
	if detail := errorDetail(body); detail != "" {
		return fmt.Sprintf("detail %q", detail)
	}
	text := []rune(strings.TrimSpace(string(body)))
	switch {
	case len(text) == 0:
		return "empty body"
	case len(text) > maxRunes:
		return fmt.Sprintf("no detail, body %q…", string(text[:maxRunes]))
	}
	return fmt.Sprintf("no detail, body %q", string(text))
}

// refusal is for the person who pressed the button.
func refusal(status int, body []byte) error {
	detail := errorDetail(body)
	switch {
	case status == http.StatusUnauthorized:
		return errors.New("Your WorkFort sign-in has ended. Sign in again, then retry.") //nolint:staticcheck // for the user
	case status == http.StatusConflict:
		return errLoanChanged
	case detail != "":
		return fmt.Errorf("Nexus refused: %s", detail) //nolint:staticcheck // a name
	case status >= 502 && status <= 504:
		return errUnreachable // a gateway on the way answered, not Nexus
	}
	return fmt.Errorf("Nexus could not do this (error %d).", status) //nolint:staticcheck // for the user
}

func (b *Bridge) call(ctx context.Context, method, path string, request any) error {
	var body []byte
	if request != nil {
		var err error
		if body, err = json.Marshal(request); err != nil {
			return err
		}
	}
	status, answer, err := b.nexus.Call(ctx, nexus, method, path, body)
	if err != nil {
		b.log.Warn("device bridge: Nexus is unreachable", "error", err)
		return errUnreachable
	}
	if status < 200 || status > 299 {
		b.log.Warn("device bridge: lease call failed", "status", status, "answer", logExcerpt(answer))
		return refusal(status, answer)
	}
	return nil
}

type lendRequest struct {
	VMID  string `json:"vm_id,omitempty"`
	JobID string `json:"job_id,omitempty"`
	// TTLSec is a length, not an end: this computer's clock may be off.
	TTLSec uint64 `json:"ttl_sec"`
}

func newLendRequest(vmID, jobID string, seconds uint64) (lendRequest, error) {
	if (vmID == "") == (jobID == "") {
		return lendRequest{}, errors.New("Choose one agent or one job to lend the phone to.") //nolint:staticcheck // for the user
	}
	if seconds == 0 || seconds > uint64(maxLoan/time.Second) {
		return lendRequest{}, errors.New("A loan can run at most 7 days.") //nolint:staticcheck // for the user
	}
	return lendRequest{vmID, jobID, seconds}, nil
}

// Lend lends a shared phone to one VM or one job. As with Extend and TakeBack,
// the new state comes over the tunnel, like that of loans changed elsewhere.
func (b *Bridge) Lend(ctx context.Context, deviceID, vmID, jobID string, seconds uint64) error {
	path, err := leasePath(deviceID)
	if err != nil {
		return err
	}
	request, err := newLendRequest(vmID, jobID, seconds)
	if err != nil {
		return err
	}
	return b.call(ctx, http.MethodPost, path, request)
}

func extendedEnd(l *Lease, add time.Duration, now time.Time) time.Time {
	from := now
	if end, ok := l.EndsAt(); ok && end.After(now) {
		from = end
	}
	end, limit := from.Add(add), now.Add(maxLoan-clockSkew)
	if end.After(limit) {
		return limit
	}
	return end
}

// Extend adds to the loan leaseID, which must still be the phone's current one.
func (b *Bridge) Extend(ctx context.Context, deviceID, leaseID string, add time.Duration) error {
	lease := b.LeaseOf(deviceID)
	if lease == nil || lease.LeaseID != leaseID {
		return errLoanChanged
	}
	path, err := leasePath(deviceID)
	if err != nil {
		return err
	}
	end := extendedEnd(lease, min(add, maxLoan), time.Now())
	// Never shorten a loan that already runs to the limit.
	if current, ok := lease.EndsAt(); ok && !end.After(current) {
		return errors.New("This loan already runs for the longest time, 7 days from now.") //nolint:staticcheck // for the user
	}
	return b.call(ctx, http.MethodPatch, path, struct {
		LeaseID   string `json:"lease_id"`
		ExpiresAt string `json:"expires_at"`
	}{leaseID, end.UTC().Format(time.RFC3339)})
}

// TakeBack ends a loan and cuts its streams, without waiting for Nexus to close
// them. When Nexus can't be told, the loan and its streams go on: only the kill
// switch works without it.
func (b *Bridge) TakeBack(ctx context.Context, deviceID string) error {
	path, err := leasePath(deviceID)
	if err != nil {
		return err
	}
	lease := b.LeaseOf(deviceID)
	if err := b.call(ctx, http.MethodDelete, path, nil); err != nil {
		return err
	}
	c := cutRequest{deviceID: deviceID}
	if lease != nil {
		c.leaseID = lease.LeaseID
	}
	b.cut(ctx, c)
	return nil
}
