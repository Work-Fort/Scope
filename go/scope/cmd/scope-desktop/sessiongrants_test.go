// SPDX-License-Identifier: Apache-2.0

//go:build desktop && linux

package main

import (
	"encoding/json"
	"io"
	"net/http"
	"os"
	"slices"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/devicebridge"
	"github.com/Work-Fort/Scope/go/scope/internal/nativemessaging"
)

// sessionNexus is the part of Nexus that says who may use a session-only device: a list in
// memory for one registration, as RemoteDeviceSessionGrants in Proto describes it.
type sessionNexus struct {
	*fort
	serial  string
	grants  []sessionGrantee
	members map[string][]string // of a team
	holder  string              // the agent that has the device
}

type sessionGrantee struct {
	Kind string `json:"kind"`
	ID   string `json:"id"`
}

const owner = "owner"

// registered waits for a share, whose list starts empty.
func (n *sessionNexus) registered() {
	n.t.Helper()
	n.serial, n.grants, n.holder = n.device(true), nil, ""
}

// put is PUT /v1/remote-devices/rdev_b/session-grants, as the Settings of this user send it.
func (n *sessionNexus) put(user, body string) int {
	n.t.Helper()
	if user != owner {
		return http.StatusForbidden
	}
	if n.serial == "" {
		return http.StatusNotFound
	}
	var r struct {
		Grants []sessionGrantee `json:"grants"`
	}
	if err := json.Unmarshal([]byte(body), &r); err != nil {
		n.t.Fatal(err)
	}
	n.grants = r.Grants
	if n.holder != "" && !n.eligible(n.holder) {
		n.holder = ""
		n.revoke()
	}
	return http.StatusOK
}

func (n *sessionNexus) eligible(agent string) bool {
	return slices.ContainsFunc(n.grants, func(g sessionGrantee) bool {
		return g.Kind == "agent" && g.ID == agent || g.Kind == "team" && slices.Contains(n.members[g.ID], agent)
	})
}

// take is an agent that asks for the device.
func (n *sessionNexus) take(agent string) int {
	n.t.Helper()
	switch {
	case n.serial == "" || !n.eligible(agent):
		return http.StatusForbidden
	case n.holder != "":
		return http.StatusConflict
	}
	n.holder, n.agent = agent, agent
	n.lendTo(agent)
	return http.StatusOK
}

func (n *sessionNexus) giveBack() {
	n.t.Helper()
	n.holder = ""
	n.revoke()
}

// TestSettingsTabSelectClaimRevokeReshare: the user shares a tab, chooses in Settings who may
// use it, and the agents take turns without being picked one at a time. The app's bridge, its
// leases and the host that Chrome starts are real; the test plays Nexus and the extension.
func TestSettingsTabSelectClaimRevokeReshare(t *testing.T) {
	t.Run("the client in this program", func(t *testing.T) { testSessionGrants(t, "") })
	t.Run("the client of a release", func(t *testing.T) {
		archive := os.Getenv(packageEnv)
		if archive == "" {
			t.Skip(packageEnv + " is not set; run .mise/tasks/test-go-browser-package")
		}
		testSessionGrants(t, archive)
	})
}

func testSessionGrants(t *testing.T, archive string) {
	b := runningApp(t)
	// Ada, Bo and Cy are active agents, and Bo has no rule for devices at all: being on the
	// list is enough. Cy is there through a team, and Eve isn't.
	n := &sessionNexus{fort: newFort(t, b), members: map[string][]string{"tm_design": {"Cy"}}}
	x := share(t, b)
	n.registered()

	var g *guest
	if archive != "" {
		g = newGuest(t, n.fort, x, archive)
	}
	// uses reads the tab as the agent that has it.
	uses := func(shareID, agent string) {
		t.Helper()
		if g != nil {
			l := gateway(t)
			g.env = []string{"NEXUS_DEVICE_BROWSER=" + l.Addr().String()}
			g.reads(shareID, "for "+agent, l)
			return
		}
		conn := n.openAs("browser", n.leases)
		// Nexus reads on only while somebody takes what the app sends.
		go io.Copy(io.Discard, conn)
		defer conn.PipeReader.Close()
		if why := within(t, conn.opened, "stream"); why != "" {
			t.Fatalf("%s: not opened: %s", agent, why)
		}
		start := hears[*nativemessaging.SessionStart](x)
		if start.ShareID != shareID {
			t.Fatalf("a session with %q, not %q", start.ShareID, shareID)
		}
		x.say(&nativemessaging.SessionReady{ShareID: shareID, SessionGeneration: start.SessionGeneration, TargetOrigin: shop})
		n.send(`{"type":"stream_close","stream_id":%d,"reason":"eof"}`, conn.id)
		hears[*nativemessaging.SessionEnd](x)
	}
	// shut: the app itself lets this agent in through no lease, whatever Nexus thinks.
	shut := func(agent string) {
		t.Helper()
		n.agent = agent
		if g != nil {
			l := gateway(t)
			g.env = []string{"NEXUS_DEVICE_BROWSER=" + l.Addr().String()}
			run := g.start()
			g.connect(l, n.leases)
			g.refused(agent, run)
			return
		}
		if why := within(t, n.openAs("browser", n.leases).opened, "refusal"); why != string(devicebridge.StaleBinding) {
			t.Fatalf("%s: %q", agent, why)
		}
		x.quiet()
	}
	takes := func(agent string, want int) {
		t.Helper()
		if got := n.take(agent); got != want {
			t.Fatalf("%s takes the tab: %d, want %d", agent, got, want)
		}
	}
	puts := func(user, grants string, want int) {
		t.Helper()
		if got := n.put(user, `{"grants":[`+grants+`]}`); got != want {
			t.Fatalf("%s: %d, want %d", user, got, want)
		}
	}
	lessee := func(want string) {
		t.Helper()
		var got string
		for end := time.Now().Add(10 * time.Second); time.Now().Before(end); time.Sleep(time.Millisecond) {
			if d := n.bridge.Status().Devices; len(d) == 1 && d[0].DeviceID != nil {
				if got = ""; d[0].Lease != nil {
					got = d[0].Lease.Lessee
				}
				if got == want {
					return
				}
			}
		}
		t.Fatalf("in use by %q, want %q", got, want)
	}
	const ada, bo, design = `{"kind":"agent","id":"Ada"}`, `{"kind":"agent","id":"Bo"}`, `{"kind":"team","id":"tm_design"}`

	// Nobody may use a new share, and nobody but its owner chooses who may.
	lessee("")
	takes("Ada", http.StatusForbidden)
	shut("Ada")
	puts("outsider", ada, http.StatusForbidden)
	takes("Ada", http.StatusForbidden)

	// All who are chosen take turns; one at a time.
	puts(owner, ada+","+bo+","+design, http.StatusOK)
	for _, agent := range []string{"Ada", "Bo", "Cy", "Ada"} {
		takes(agent, http.StatusOK)
		lessee(agent)
		uses("s1", agent)
		takes("Bo", http.StatusConflict)
		takes("Eve", http.StatusForbidden)
		shut("Eve")
		n.giveBack()
		lessee("")
		shut(agent)
	}

	// Removing the agent that has the tab ends its use, and the others stay.
	takes("Bo", http.StatusOK)
	lessee("Bo")
	uses("s1", "Bo")
	puts(owner, ada+","+design, http.StatusOK)
	lessee("")
	shut("Bo")
	takes("Bo", http.StatusForbidden)

	// Disconnect ends the use, and the agent may take the tab again.
	takes("Cy", http.StatusOK)
	lessee("Cy")
	if _, err := n.bridge.Invoke(t.Context(), "take_back_device", json.RawMessage(`{"deviceId":"rdev_b"}`)); err != nil {
		t.Fatal(err)
	}
	n.holder = ""
	lessee("")
	shut("Cy")
	takes("Cy", http.StatusOK)
	lessee("Cy")
	uses("s1", "Cy")

	// The end of the share ends the list with it, and the next share is another device.
	old := n.serial
	if err := b.tabs.Stop(old); err != nil {
		t.Fatal(err)
	}
	hears[*nativemessaging.ShareEnd](x)
	x.say(&nativemessaging.ShareEnded{ShareID: "s1", Reason: nativemessaging.HostEnded})
	n.device(false)
	n.serial = ""
	shut("Cy")
	x.say(&nativemessaging.Share{ShareID: "s2", TargetOrigin: shop})
	if n.registered(); n.serial == old {
		t.Fatal("the new share is the same device")
	}
	lessee("")
	for _, agent := range []string{"Ada", "Bo", "Cy"} {
		takes(agent, http.StatusForbidden)
		shut(agent)
	}
	puts(owner, bo, http.StatusOK)
	takes("Bo", http.StatusOK)
	lessee("Bo")
	uses("s2", "Bo")

	// The app wrote no lasting rule: all that it asked of the fort is the end of one use.
	n.mu.Lock()
	defer n.mu.Unlock()
	if want := []string{"nexus DELETE /v1/remote-devices/rdev_b/lease"}; !slices.Equal(n.calls, want) {
		t.Errorf("the app asked for %q", n.calls)
	}
}
