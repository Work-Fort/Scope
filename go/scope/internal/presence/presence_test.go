// SPDX-License-Identifier: Apache-2.0

package presence

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"reflect"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

// forts is a host without a network.
type forts struct {
	mu       sync.Mutex
	signIns  map[string]string
	services map[string][]string
	status   int
	slow     string // a fort that never answers
	sent     []string
	bodies   []string
}

func (f *forts) ClientID(context.Context) (string, error) { return "Jm3vK8sQ2xT7pLw9RbYc4A", nil }

func (f *forts) SignIns(context.Context) (map[string]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return maps.Clone(f.signIns), nil
}

func (f *forts) ServiceNames(ctx context.Context, fort string) []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.services[fort]
}

func (f *forts) CallFort(ctx context.Context, fort, service, method, path string, body []byte) (int, []byte, error) {
	f.mu.Lock()
	slow, status := f.slow == fort, f.status
	f.sent = append(f.sent, fort+" "+service+" "+method+" "+path)
	f.bodies = append(f.bodies, string(body))
	f.mu.Unlock()
	if slow {
		<-ctx.Done()
		return 0, nil, ctx.Err()
	}
	return status, []byte(`{"client":{},"operations":[{"kind":"restart"}]}`), nil
}

func (f *forts) set(change func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	change()
}

// took is how many reports came since the last call.
func (f *forts) took() (n int) {
	synctest.Wait()
	f.set(func() { n, f.sent = len(f.sent), nil })
	return n
}

func start(t *testing.T, f *forts, client func(context.Context) (domain.Client, error)) *Reporter {
	r := New(func() Host { return f }, client)
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { defer close(done); r.Run(ctx) }()
	t.Cleanup(func() { cancel(); <-done })
	return r
}

func TestWhenAFortHears(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := &forts{status: 200, signIns: map[string]string{"a": "me"}, services: map[string][]string{"a": {"flow", "sentinel"}}}
		var mu sync.Mutex
		client := domain.Client{Platform: "linux", Version: "v0.192.0"}
		r := start(t, f, func(context.Context) (domain.Client, error) { mu.Lock(); defer mu.Unlock(); return client, nil })
		want := func(what string, n int) {
			t.Helper()
			if got := f.took(); got != n {
				t.Errorf("%s: %d reports, want %d", what, got, n)
			}
		}
		want("at the start", 1)
		r.Wake()
		want("nothing new", 0)
		time.Sleep(every + time.Second)
		want("now and then", 1)
		mu.Lock()
		client.Currency, client.CheckedAt = domain.UpToDate, time.Now()
		mu.Unlock()
		r.Wake()
		want("after a check for updates", 1)
		f.set(func() { f.signIns["a"] = "somebody else" })
		r.Wake()
		want("after another user signed in", 1)
		f.set(func() { f.signIns = nil })
		r.Wake()
		time.Sleep(2 * every)
		want("signed out", 0)
		f.set(func() { f.signIns = map[string]string{"a": "me"}; f.status = 502 })
		r.Wake()
		want("signed in again", 1)
		time.Sleep(retry + time.Second)
		want("again after a failure", 1)
		f.set(func() { f.status = 404 })
		time.Sleep(retry)
		want("a Sentinel without the route", 1)
		time.Sleep(every - time.Minute)
		want("which isn't asked again soon", 0)
	})
}

func TestAFortWithoutSentinelHearsNothing(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := &forts{status: 200, signIns: map[string]string{"a": "me", "down": "me"}, services: map[string][]string{"a": {"flow"}}}
		asked := false
		start(t, f, func(context.Context) (domain.Client, error) { asked = true; return domain.Client{}, nil })
		time.Sleep(3 * every)
		if n := f.took(); n != 0 || asked {
			t.Errorf("%d reports, asked %v", n, asked)
		}
		f.set(func() { f.services["down"] = []string{"sentinel"} })
		time.Sleep(retry + time.Second)
		if n := f.took(); n != 1 {
			t.Errorf("back again: %d reports", n)
		}
	})
}

func TestASlowFortHoldsUpNoOther(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		both := []string{"sentinel"}
		f := &forts{status: 200, slow: "a", signIns: map[string]string{"a": "me", "b": "me"}, services: map[string][]string{"a": both, "b": both}}
		start(t, f, func(context.Context) (domain.Client, error) {
			return domain.Client{Platform: "linux", Version: "v1.0.0"}, nil
		})
		if n := f.took(); n != 2 {
			t.Errorf("%d reports", n)
		}
		time.Sleep(limit + retry + time.Second)
		if n := f.took(); n != 1 {
			t.Errorf("%d reports after the slow fort's time was up", n)
		}
	})
}

func TestAnUnknownClientIsNotReported(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := &forts{status: 200, signIns: map[string]string{"a": "me"}, services: map[string][]string{"a": {"sentinel"}}}
		start(t, f, func(context.Context) (domain.Client, error) { return domain.Client{}, errors.New("no answer") })
		if n := f.took(); n != 0 {
			t.Errorf("%d reports", n)
		}
	})
}

func TestWhatAFortHears(t *testing.T) {
	checked := time.Date(2027, 1, 2, 9, 55, 0, 0, time.UTC)
	for _, c := range []struct {
		client domain.Client
		want   map[string]any
	}{
		{domain.Client{Platform: "linux", Version: "v0.192.0", OSVersion: "Arch Linux", Channel: "aur", Currency: domain.UpdateAvailable, CheckedAt: checked},
			map[string]any{"client_platform": "linux", "client_version": "0.192.0", "os_version": "Arch Linux", "install_channel": "aur",
				"version_currency": "UPDATE_CURRENCY_UPDATE_AVAILABLE", "version_checked_at": "2027-01-02T09:55:00Z"}},
		{domain.Client{Platform: "android", Version: "0.193.2", Currency: domain.UpToDate, CheckedAt: checked},
			map[string]any{"client_platform": "android", "client_version": "0.193.2",
				"version_currency": "UPDATE_CURRENCY_UP_TO_DATE", "version_checked_at": "2027-01-02T09:55:00Z"}},
		// A check that failed after one that worked.
		{domain.Client{Platform: "macos", Version: "v0.193.2", CheckedAt: checked},
			map[string]any{"client_platform": "macos", "client_version": "0.193.2", "version_checked_at": "2027-01-02T09:55:00Z"}},
		// Without a check, nobody can know.
		{domain.Client{Platform: "windows", Version: "dev", Currency: domain.UpToDate},
			map[string]any{"client_platform": "windows", "client_version": "dev"}},
	} {
		f := &forts{status: 200, signIns: map[string]string{"a": "me"}, services: map[string][]string{"a": {"sentinel"}}}
		r := New(func() Host { return f }, func(context.Context) (domain.Client, error) { return c.client, nil })
		r.round(t.Context())
		if len(f.sent) != 1 || f.sent[0] != "a sentinel POST /v1/connected-clients" {
			t.Fatalf("sent %q", f.sent)
		}
		var got map[string]any
		if err := json.Unmarshal([]byte(f.bodies[0]), &got); err != nil {
			t.Fatal(err)
		}
		c.want["client_id"] = "Jm3vK8sQ2xT7pLw9RbYc4A"
		for _, empty := range []string{"os_version", "version_currency"} { // may be written out
			if v := got[empty]; v == "" || v == "UPDATE_CURRENCY_UNSPECIFIED" {
				delete(got, empty)
			}
		}
		if !reflect.DeepEqual(got, c.want) {
			t.Errorf("%+v:\n got %v\nwant %v", c.client, got, c.want)
		}
	}
}
