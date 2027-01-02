// SPDX-License-Identifier: Apache-2.0

package main

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestActiveShells(t *testing.T) {
	now := time.Date(2027, 1, 1, 12, 0, 0, 0, time.UTC)
	entry := func(lease, endpoint, more string) string {
		return `{"lease_id":"` + lease + `","kind":"shell","endpoint":"` + endpoint + `"` + more + `}`
	}
	list := func(entries ...string) string {
		return `{"vm_instance_id":"run-1","revision":"2","endpoints":[` + strings.Join(entries, ",") + `]}`
	}
	const forever = `,"until_revoked":true`
	a := lentShell{"l1", "10.0.0.1:5001"}
	b := lentShell{"l2", "10.0.0.1:5002"}
	first := entry("l1", "10.0.0.1:5001", forever)

	for name, c := range map[string]struct {
		file string
		want []lentShell
	}{
		"before the first loan": {`{"vm_instance_id":"run-1","revision":"1"}`, nil},
		"null endpoints":        {`{"revision":"1","endpoints":null}`, nil},
		"until revoked":         {list(first), []lentShell{a}},
		"an older Nexus":        {list(entry("l1", "10.0.0.1:5001", "")), []lentShell{a}},
		"expires later":         {list(entry("l1", "10.0.0.1:5001", `,"expires_at":"2027-01-01T12:00:01Z"`)), []lentShell{a}},
		"expires now":           {list(entry("l1", "10.0.0.1:5001", `,"expires_at":"2027-01-01T12:00:00Z"`)), nil},
		"one expired":           {list(entry("l1", "10.0.0.1:5001", `,"expires_at":"2027-01-01T11:59:59Z"`), entry("l2", "10.0.0.1:5002", forever)), []lentShell{b}},
		"two":                   {list(first, entry("l2", "10.0.0.1:5002", "")), []lentShell{a, b}},
		"the same one twice":    {list(first, entry("l2", "10.0.0.1:5001", forever)), []lentShell{a}},
		"IPv6":                  {list(entry("l1", "[fd00::1]:5001", forever)), []lentShell{{"l1", "[fd00::1]:5001"}}},
		"other devices":         {list(`{"lease_id":"p","kind":"adb","endpoint":"nonsense","until_revoked":true,"expires_at":"x"}`, first), []lentShell{a}},
		"a newer Nexus":         {list(entry("l1", "10.0.0.1:5001", forever+`,"future":{"x":1}`)), []lentShell{a}},
	} {
		if got, err := activeShells([]byte(c.file), now); err != nil || !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: %v, %v; want %v", name, got, err, c.want)
		}
	}
	// None of them leaves the good shell as the only choice.
	for name, file := range map[string]string{
		"no file content":  ``,
		"half a file":      list(first)[:60],
		"not an object":    `[]`,
		"no revision":      `{"endpoints":[` + first + `]}`,
		"revision 0":       `{"revision":"0","endpoints":[` + first + `]}`,
		"a host name":      list(first, entry("l2", "localhost:5002", forever)),
		"a URL":            list(first, entry("l2", "tcp://10.0.0.1:5002", forever)),
		"no port":          list(first, entry("l2", "10.0.0.1", forever)),
		"no endpoint":      list(first, entry("l2", "", forever)),
		"two sorts of end": list(first, entry("l2", "10.0.0.1:5002", forever+`,"expires_at":"2027-01-01T13:00:00Z"`)),
		"no time":          list(first, entry("l2", "10.0.0.1:5002", `,"expires_at":"tomorrow"`)),
	} {
		if got, err := activeShells([]byte(file), now); err == nil || got != nil {
			t.Errorf("%s: %v, %v", name, got, err)
		}
	}
}

// The list of what is lent decides, and is read for every run.
func TestWhichShell(t *testing.T) {
	dir := t.TempDir()
	devicesFile = filepath.Join(dir, "default")
	path := filepath.Join(dir, "list")
	const a, b, old = "127.0.0.1:5001", "127.0.0.1:5002", "127.0.0.1:5003"
	lent := func(addresses ...string) string {
		var all []string
		for i, x := range addresses {
			all = append(all, `{"lease_id":"l`+string(rune('1'+i))+`","kind":"shell","endpoint":"`+x+`","until_revoked":true}`)
		}
		return `{"revision":"2","endpoints":[` + strings.Join(all, ",") + `]}`
	}
	both := []lentShell{{"l1", a}, {"l2", b}}
	for _, c := range []struct {
		name, file, chosen string
		env                map[string]string
		want               string
		code               int
		shells             []lentShell
	}{
		{"one", lent(a), "", map[string]string{devicesEnv: path}, a, exitOK, nil},
		{"Adjutant's list", lent(a), "", map[string]string{adjutantDevicesEnv: path}, a, exitOK, nil},
		{"none", lent(), "", map[string]string{devicesEnv: path}, "", exitLost, nil},
		{"several", lent(a, b), "", map[string]string{devicesEnv: path}, "", exitUsage, both},
		{"several, chosen", lent(a, b), b, map[string]string{devicesEnv: path}, b, exitOK, nil},
		{"chosen, but not lent any more", lent(a), old, map[string]string{devicesEnv: path}, "", exitLost, both[:1]},
		{"chosen, none lent", lent(), a, map[string]string{devicesEnv: path}, "", exitLost, nil},
		// The variable from the start of the machine never stands in for a list.
		{"old variable, none lent", lent(), "", map[string]string{devicesEnv: path, endpointEnv: old}, "", exitLost, nil},
		{"old variable, another lent", lent(a), "", map[string]string{devicesEnv: path, endpointEnv: old}, a, exitOK, nil},
		{"old variable, several lent", lent(a, b), "", map[string]string{devicesEnv: path, endpointEnv: a}, "", exitUsage, both},
		{"old variable, bad list", "{", "", map[string]string{devicesEnv: path, endpointEnv: old}, "", exitLost, nil},
		{"old variable, missing list", "", "", map[string]string{devicesEnv: path + "x", endpointEnv: old}, "", exitLost, nil},
		// Without any list, there is nothing else to go by.
		{"no list", "", "", map[string]string{endpointEnv: old}, old, exitOK, nil},
		{"no list, chosen", "", a, map[string]string{endpointEnv: old}, a, exitOK, nil},
		{"no list, bad variable", "", "", map[string]string{endpointEnv: "localhost:1"}, "", exitUsage, nil},
		{"nothing", "", "", nil, "", exitLost, nil},
	} {
		if err := os.WriteFile(path, []byte(c.file), 0o600); err != nil {
			t.Fatal(err)
		}
		var out output
		got, code := find(c.chosen, func(k string) string { return c.env[k] }, &out)
		if got != c.want || code != c.code || (out.Error == nil) != (code == exitOK) || !reflect.DeepEqual(out.Shells, c.shells) {
			t.Errorf("%s: %q, %d, %+v", c.name, got, code, out)
		}
	}
	// The default place counts as a list too.
	if err := os.WriteFile(devicesFile, []byte(lent()), 0o600); err != nil {
		t.Fatal(err)
	}
	if got, code := find("", func(k string) string { return map[string]string{endpointEnv: old}[k] }, &output{}); code != exitLost {
		t.Errorf("used %q", got)
	}
}
