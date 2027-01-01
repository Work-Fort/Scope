// SPDX-License-Identifier: Apache-2.0

package devicebridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"strings"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// errUnreachable is for the user.
var errUnreachable = errors.New("Could not reach the fort. Check the connection, then try again.") //nolint:staticcheck // for the user

func loanChanged(what string) error {
	return fmt.Errorf("This %s's loan has changed in the meantime. Check who has it, then try again.", what) //nolint:staticcheck // for the user
}

// Duration is how long the owner lends a device: a number of seconds without a
// limit, or until it is taken back.
type Duration struct {
	Seconds      uint64
	UntilRevoked bool
}

// lastSecond is the end of what RFC 3339 and Proto can say.
var lastSecond = time.Date(9999, 12, 31, 23, 59, 59, 0, time.UTC)

func after(from time.Time, seconds uint64) time.Time {
	if left := lastSecond.Unix() - from.Unix(); left <= 0 || seconds >= uint64(left) {
		return lastSecond
	}
	return time.Unix(from.Unix()+int64(seconds), 0).UTC()
}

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
func refusal(what string, status int, body []byte) error {
	detail := errorDetail(body)
	switch {
	case status == http.StatusUnauthorized:
		return errors.New("Your WorkFort sign-in has ended. Sign in again, then retry.") //nolint:staticcheck // for the user
	case status == http.StatusConflict:
		return loanChanged(what)
	case detail != "":
		return fmt.Errorf("Compute refused: %s", detail) //nolint:staticcheck // a name
	case status >= 502 && status <= 504:
		return errUnreachable // a gateway on the way answered, not Nexus
	}
	return fmt.Errorf("Compute could not do this (error %d).", status) //nolint:staticcheck // for the user
}

func (b *Bridge) call(ctx context.Context, method, path, what string, body []byte) error {
	status, answer, err := b.nexus.Call(ctx, nexus, method, path, body)
	if err != nil {
		b.log.Warn("device bridge: Nexus is unreachable", "error", err)
		return errUnreachable
	}
	if status < 200 || status > 299 {
		b.log.Warn("device bridge: lease call failed", "status", status, "answer", logExcerpt(answer))
		return refusal(what, status, answer)
	}
	return nil
}

func newLendRequest(vmID, jobID, what string, d Duration, now time.Time) ([]byte, error) {
	if (vmID == "") == (jobID == "") {
		return nil, fmt.Errorf("Choose one agent or one job to lend the %s to.", what) //nolint:staticcheck // for the user
	}
	switch {
	case d.UntilRevoked:
		return wire.LeaseDevice(vmID, jobID, wire.LeaseDuration{UntilRevoked: true})
	case d.Seconds == 0:
		return nil, errNoDuration
	case d.Seconds > math.MaxInt32:
		return wire.LeaseDevice(vmID, jobID, wire.LeaseDuration{ExpiresAt: after(now, d.Seconds).Format(time.RFC3339)})
	}
	// A length where it fits, not an end: this computer's clock may be off.
	return wire.LeaseDevice(vmID, jobID, wire.LeaseDuration{TTLSec: int32(d.Seconds)})
}

// errNoDuration: Nexus would take a lease without a duration for its own default.
var errNoDuration = errors.New("a loan needs a duration")

// nounOf is what the user calls a registered device.
func (b *Bridge) nounOf(deviceID string) string {
	for _, d := range b.Status().Devices {
		if d.DeviceID != nil && *d.DeviceID == deviceID {
			return noun(d.LocalID)
		}
	}
	return noun("")
}

// Lend lends a shared device to one VM or one job. As with Extend and TakeBack,
// the new state comes over the tunnel, like that of loans changed elsewhere.
func (b *Bridge) Lend(ctx context.Context, deviceID, vmID, jobID string, d Duration) error {
	path, err := leasePath(deviceID)
	if err != nil {
		return err
	}
	what := b.nounOf(deviceID)
	request, err := newLendRequest(vmID, jobID, what, d, time.Now())
	if err != nil {
		return err
	}
	return b.call(ctx, http.MethodPost, path, what, request)
}

func extendedEnd(l *Lease, seconds uint64, now time.Time) time.Time {
	from := now
	if end, ok := l.EndsAt(); ok && end.After(now) {
		from = end
	}
	return after(from, seconds)
}

// Extend adds to the loan leaseID, which must still be the device's current one.
func (b *Bridge) Extend(ctx context.Context, deviceID, leaseID string, d Duration) error {
	what, lease := b.nounOf(deviceID), b.LeaseOf(deviceID)
	// Adding to a loan without an end would shorten it.
	if lease == nil || lease.LeaseID != leaseID || lease.UntilRevoked {
		return loanChanged(what)
	}
	path, err := leasePath(deviceID)
	if err != nil {
		return err
	}
	duration := wire.LeaseDuration{UntilRevoked: d.UntilRevoked}
	if !d.UntilRevoked {
		if d.Seconds == 0 {
			return errNoDuration
		}
		duration.ExpiresAt = extendedEnd(lease, d.Seconds, time.Now()).UTC().Format(time.RFC3339)
	}
	request, err := wire.ExtendDeviceLease(leaseID, duration)
	if err != nil {
		return err
	}
	return b.call(ctx, http.MethodPatch, path, what, request)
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
	if err := b.call(ctx, http.MethodDelete, path, b.nounOf(deviceID), nil); err != nil {
		return err
	}
	c := cutRequest{deviceID: deviceID}
	if lease != nil {
		c.leaseID = lease.LeaseID
	}
	b.cut(ctx, c)
	return nil
}
