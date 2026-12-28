// SPDX-License-Identifier: Apache-2.0

package devicebridge

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestLendRequests(t *testing.T) {
	for _, c := range []struct {
		vm, job string
		seconds uint64
		want    string
	}{
		{"vm_1", "", 3600, `{"vm_id":"vm_1","ttl_sec":3600}`},
		{"", "job-1", 7 * 86400, `{"job_id":"job-1","ttl_sec":604800}`},
		{"", "", 60, ""},
		{"v", "j", 60, ""},
		{"v", "", 0, ""},
		{"v", "", 7*86400 + 1, ""},
	} {
		r, err := newLendRequest(c.vm, c.job, c.seconds)
		if got, _ := json.Marshal(r); (err != nil) != (c.want == "") || err == nil && string(got) != c.want {
			t.Errorf("%+v: %s %v", c, got, err)
		}
	}
}

func TestExtendedEnd(t *testing.T) {
	now := time.Date(2026, 12, 24, 8, 0, 0, 0, time.UTC)
	for current, want := range map[string]string{
		"2026-12-24T08:30:00Z": "2026-12-24T09:30:00Z",
		"":                     "2026-12-24T09:00:00Z",
		"2026-12-24T07:00:00Z": "2026-12-24T09:00:00Z", // has passed: from now
		"2026-12-31T07:30:00Z": "2026-12-31T07:59:00Z", // the limit
	} {
		l := &Lease{}
		if current != "" {
			l.ExpiresAt = &current
		}
		if got := extendedEnd(l, time.Hour, now).Format(time.RFC3339); got != want {
			t.Errorf("%s: %s, not %s", current, got, want)
		}
	}
}

func TestLeasePath(t *testing.T) {
	if got, err := leasePath("rdev_bc6"); err != nil || got != "/v1/remote-devices/rdev_bc6/lease" {
		t.Errorf("%s %v", got, err)
	}
	for _, bad := range []string{"", "../vms", "a/b", "a?b", "a%2f", "é"} {
		if _, err := leasePath(bad); err == nil {
			t.Errorf("took %q", bad)
		}
	}
}

func TestRefusals(t *testing.T) {
	for _, c := range []struct {
		status     int
		body, want string
	}{
		{404, `{"status":404,"detail":"no such VM"}`, "Nexus refused: no such VM"},
		{401, "", "Your WorkFort sign-in has ended. Sign in again, then retry."},
		{409, "{}", errLoanChanged.Error()},
		{500, "oops", "Nexus could not do this (error 500)."},
		{500, `{"detail":7}`, "Nexus could not do this (error 500)."},
		{503, `{"detail":"peer lookup failed"}`, "Nexus refused: peer lookup failed"},
		{502, "<html>", errUnreachable.Error()},
		{504, `{"detail":" "}`, errUnreachable.Error()},
	} {
		if got := refusal(c.status, []byte(c.body)).Error(); got != c.want {
			t.Errorf("%d %s: %q", c.status, c.body, got)
		}
	}
	long := strings.Repeat("é", 200)
	for body, want := range map[string]string{
		`{"detail":"peer lookup failed"}`: `detail "peer lookup failed"`,
		"<html>\n<p>Bad gateway":          `no detail, body "<html>\n<p>Bad gateway"`,
		" ":                               "empty body",
		long + "é":                        `no detail, body "` + long + `"…`,
	} {
		if got := logExcerpt([]byte(body)); got != want {
			t.Errorf("got %s", got)
		}
	}
}

func TestLendAndExtendCommands(t *testing.T) {
	f := start(t, newFake(pixel("A")))
	var calls []string
	f.nexus.lease = func(method, path, body string) (int, string) {
		calls = append(calls, method+" "+path+" "+body)
		return 200, "{}"
	}
	invoke := func(command, args string) string {
		if _, err := f.bridge.Invoke(t.Context(), command, json.RawMessage(args)); err != nil {
			return err.Error()
		}
		return ""
	}
	if err := invoke("lend_device", `{"deviceId":"rdev_a","vmId":"vm_1","jobId":null,"seconds":3600}`); err != "" {
		t.Fatal(err)
	}
	if want := `POST /v1/remote-devices/rdev_a/lease {"vm_id":"vm_1","ttl_sec":3600}`; calls[0] != want {
		t.Errorf("got %s", calls[0])
	}

	end := time.Now().Add(time.Hour).UTC().Truncate(time.Second)
	f.send(strings.Replace(leaseUpdated, "2026-12-24T14:30:00Z", end.Format(time.RFC3339), 1))
	eventually(t, "the lease", func() bool { return f.row().Lease != nil })
	if err := invoke("extend_device_loan", `{"deviceId":"rdev_a","leaseId":"l1","seconds":60}`); err != "" {
		t.Fatal(err)
	}
	if want := `PATCH /v1/remote-devices/rdev_a/lease {"lease_id":"l1","expires_at":"` + end.Add(time.Minute).Format(time.RFC3339) + `"}`; calls[1] != want {
		t.Errorf("got %s", calls[1])
	}
	for args, want := range map[string]string{
		`{"deviceId":"rdev_a","leaseId":"old","seconds":60}`: errLoanChanged.Error(),
		`{"deviceId":"rdev_a","leaseId":"l1"}`:               `extend_device_loan needs "seconds"`,
	} {
		if got := invoke("extend_device_loan", args); got != want {
			t.Errorf("%s: %q", args, got)
		}
	}
	f.nexus.down.Store(true)
	if got := invoke("take_back_device", `{"deviceId":"rdev_a"}`); got != errUnreachable.Error() {
		t.Errorf("got %q", got)
	}
	if invoke("lend_device", `{"deviceId":"rdev_a","vmId":"v","seconds":-1}`) == "" || invoke("open_shell", "") == "" {
		t.Error("took a bad command")
	}
	for _, c := range Commands {
		if strings.HasPrefix(invoke(c, "{}"), "unknown command") {
			t.Errorf("%s is not answered", c)
		}
	}
}
