// SPDX-License-Identifier: Apache-2.0

package sudoapproval

import (
	"bufio"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/sudoapprover"
)

// The Go approver starts commands through the program that it is in, here this one.
func init() { sudoapprover.RunLauncher() }

// TestDesktopWithTheApprover has the desktop answer requests of the real approver.
func TestDesktopWithTheApprover(t *testing.T) {
	const ann, bot = 4_000_001, 4_000_003
	dir, err := os.MkdirTemp("", "sudoapproval")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	config := filepath.Join(dir, "my.toml")
	text := fmt.Sprintf("admin_group = \"wheel\"\nagent_accounts = [\"bot\"]\nstate_dir = %q\njobs_dir = %q\nplans_dir = %q\nsudo_path = \"/usr/bin/true\"\n",
		filepath.Join(dir, "state"), filepath.Join(dir, "jobs"), filepath.Join(dir, "plans"))
	if err := os.WriteFile(config, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
	c, err := sudoapprover.LoadConfig(config, uint32(os.Getuid()))
	if err != nil {
		t.Fatal(err)
	}
	service, err := sudoapprover.NewService(c, "pc", madeUp{ann: "ann", bot: "bot"}, uint32(os.Getuid()))
	if err != nil {
		t.Fatal(err)
	}
	serve := service.ServeConn
	ours, theirs := net.Pipe()
	t.Cleanup(func() { ours.Close() })
	go serve(bot, theirs)
	agent := &peer{ours, t, bufio.NewReader(ours)}
	submit := func(argument string) string {
		t.Helper()
		agent.send(fmt.Sprintf(`{"type":"submit","argv":["/usr/bin/true",%q],"cwd":"/","notify_agent_id":"agt_1"}`, argument))
		reply := agent.read()
		id, _ := reply["id"].(string)
		if reply["type"] != "submitted" || id == "" {
			t.Fatal(reply)
		}
		return id
	}
	ended := func(id, want string) {
		t.Helper()
		agent.send(fmt.Sprintf(`{"type":"status","id":%q,"wait":true}`, id))
		if s := agent.read(); s["state"] != want {
			t.Fatalf("got %v, want %s", s, want)
		}
	}

	first := submit("1")
	d := newDesktop(t)
	go serve(ann, next(t, d.conns))
	if toast := next(t, d.toasts.shown); toast.Key != key(first) || !offersApprove(toast) {
		t.Fatalf("%+v", toast)
	}
	d.report(ToastEvent{key(first), "approve"})
	ended(first, "completed")

	second := submit("2")
	for toast := next(t, d.toasts.shown); toast.Key != key(second); {
		toast = next(t, d.toasts.shown)
	}
	d.must("show", fmt.Sprintf(`{"id":%q}`, second))
	if v := d.must("request", fmt.Sprintf(`{"id":%q}`, second)).(*detail); v.Executable == "" || v.Requester != "bot" {
		t.Fatalf("%+v", v)
	}
	d.must("answer", fmt.Sprintf(`{"id":%q,"approve":false}`, second))
	ended(second, "denied")
	until(t, "nothing is open", func() bool { return d.Summary().Open == 0 })

	// Approved in the window, which then shows how it goes on.
	third := submit("3")
	until(t, "it is open", func() bool { return d.Summary().Open == 1 })
	d.must("show", fmt.Sprintf(`{"id":%q}`, third))
	d.must("answer", fmt.Sprintf(`{"id":%q,"approve":true}`, third))
	ended(third, "completed")
	until(t, "the agent has the result", func() bool {
		state := d.must("state", "").(snapshot)
		if state.View.id != third || len(state.Runs) != 2 || state.Runs[0].ID != third {
			return false
		}
		r := state.Runs[0]
		return r.State == "completed" && r.ExitCode != nil && *r.ExitCode == 0 && r.ResultRead && r.EndedAt != nil
	})
	if got := d.must("output", fmt.Sprintf(`{"id":%q,"stream":"stdout","offset":0}`, third)).(*outputPart); len(got.Data) != 0 || got.Size != 0 {
		t.Fatalf("%+v", got)
	}
}

// madeUp are accounts by user ID. ann is an admin.
type madeUp map[uint32]string

func (m madeUp) ByUID(uid uint32) (*sudoapprover.Account, error) {
	if name, ok := m[uid]; ok {
		return &sudoapprover.Account{UID: uid, Name: name}, nil
	}
	return nil, nil
}

func (m madeUp) ByName(name string) (*sudoapprover.Account, error) {
	for uid, n := range m {
		if n == name {
			return m.ByUID(uid)
		}
	}
	return nil, nil
}

func (m madeUp) Groups(a sudoapprover.Account) ([]string, error) {
	if a.Name == "ann" {
		return []string{"ann", "wheel"}, nil
	}
	return []string{a.Name}, nil
}

func (madeUp) GroupExists(string) (bool, error)        { return true, nil }
func (madeUp) DirectUse(sudoapprover.Account) []string { return nil }
