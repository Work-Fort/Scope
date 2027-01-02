// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"os"
	"path/filepath"
	"testing"
)

func TestRightsOf(t *testing.T) {
	folder, self := t.TempDir(), uint32(os.Getuid())
	config, socket := filepath.Join(folder, "config.toml"), filepath.Join(folder, "approver.sock")
	accounts := &fakeAccounts{table: map[uint32]fakeAccount{}}
	accounts.set(1001, "approver", "wheel")
	accounts.set(1002, "plain", "users")
	accounts.set(1003, "docker-user", "docker")
	check := func(when string, uid uint32, want Rights, known bool) {
		t.Helper()
		got, err := rightsOf(uid, config, socket, self, accounts)
		if got != want || (err == nil) != known {
			t.Errorf("%s: %d has %+v, %v; want %+v, known %v", when, uid, got, err, want, known)
		}
	}
	check("no approver", 1001, Rights{Root: true}, true)
	check("no approver", 1002, Rights{}, true)
	check("no approver", 1003, Rights{Root: true}, true)
	check("no approver", 0, Rights{Approves: true, Root: true}, true)
	check("no approver", 4711, Rights{}, false)

	if err := os.WriteFile(socket, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	check("a service without the config", 1002, Rights{}, false)

	write := func(text string, mode os.FileMode) {
		t.Helper()
		if err := os.WriteFile(config, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(config, mode); err != nil {
			t.Fatal(err)
		}
	}
	good := "admin_group = \"wheel\"\nagent_accounts = [\"agent\"]\n"
	write(good, 0o600)
	check("approver", 1001, Rights{Approves: true, Root: true}, true)
	check("approver", 1002, Rights{}, true)
	check("approver", 1003, Rights{Root: true}, true)
	write(good+"local_approval = false\n[remote]\nmachine_id = \"m\"\nflow_url = \"https://flow.example\"\nflow_instance = \"i\"\ntoken_file = \"/t\"\n", 0o600)
	check("signing only", 1001, Rights{Approves: true, Root: true}, true)
	write("admin_group = 3", 0o600)
	check("a broken config", 1002, Rights{}, false)
	write(good, 0o666)
	check("a config that others can change", 1002, Rights{}, false)
}
