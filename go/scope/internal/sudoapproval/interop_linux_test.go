// SPDX-License-Identifier: Apache-2.0

package sudoapproval

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/sudoapprover"
)

// The Go approver starts commands through the program that it is in, here this one.
func init() { sudoapprover.RunLauncher() }

// TestDesktopWithTheApprovers has the desktop answer requests of the real approvers, the Go
// one and the Rust one, whose programs are in the folder SUDO_APPROVER_RUST.
func TestDesktopWithTheApprovers(t *testing.T) {
	const ann, bot = 4_000_001, 4_000_003
	for _, rust := range []bool{false, true} {
		t.Run(map[bool]string{false: "Go", true: "Rust"}[rust], func(t *testing.T) {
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
			var serve func(uid uint32, c net.Conn)
			if rust {
				programs := os.Getenv("SUDO_APPROVER_RUST")
				if programs == "" {
					t.Skip("SUDO_APPROVER_RUST is not set")
				}
				host := exec.Command(filepath.Join(programs, "sudo-approver-testhost"), config, dir)
				host.Stderr = os.Stderr
				if err := host.Start(); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = host.Process.Kill(); _ = host.Wait() })
				serve = func(uid uint32, c net.Conn) {
					defer c.Close()
					path := filepath.Join(dir, map[uint32]string{ann: "ann", bot: "bot"}[uid])
					var service net.Conn
					var err error
					for end := time.Now().Add(patience); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
						if service, err = net.Dial("unix", path); err == nil {
							break
						}
					}
					if err != nil {
						t.Error(err)
						return
					}
					defer service.Close()
					go func() { _, _ = io.Copy(c, service); c.Close() }()
					_, _ = io.Copy(service, c)
				}
			} else {
				c, err := sudoapprover.LoadConfig(config, uint32(os.Getuid()))
				if err != nil {
					t.Fatal(err)
				}
				service, err := sudoapprover.NewService(c, "pc", madeUp{ann: "ann", bot: "bot"}, uint32(os.Getuid()))
				if err != nil {
					t.Fatal(err)
				}
				serve = service.ServeConn
			}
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
		})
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
