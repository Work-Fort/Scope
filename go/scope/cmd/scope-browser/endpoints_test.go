// SPDX-License-Identifier: Apache-2.0

package main

import (
	"bytes"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestActiveBrowsers(t *testing.T) {
	now := time.Date(2027, 1, 1, 12, 0, 0, 0, time.UTC)
	entry := func(lease, endpoint, more string) string {
		return `{"lease_id":"` + lease + `","kind":"browser","endpoint":"` + endpoint + `"` + more + `}`
	}
	list := func(entries ...string) string {
		return `{"vm_instance_id":"run-1","revision":"2","endpoints":[` + strings.Join(entries, ",") + `]}`
	}
	const forever = `,"until_revoked":true`
	a := lentBrowser{"l1", "10.0.0.1:5001"}
	b := lentBrowser{"l2", "10.0.0.1:5002"}
	first := entry("l1", "10.0.0.1:5001", forever)

	for name, c := range map[string]struct {
		file string
		want []lentBrowser
	}{
		"before the first loan": {`{"vm_instance_id":"run-1","revision":"1"}`, nil},
		"null endpoints":        {`{"revision":"1","endpoints":null}`, nil},
		"until revoked":         {list(first), []lentBrowser{a}},
		"an older Nexus":        {list(entry("l1", "10.0.0.1:5001", "")), []lentBrowser{a}},
		"expires later":         {list(entry("l1", "10.0.0.1:5001", `,"expires_at":"2027-01-01T12:00:01Z"`)), []lentBrowser{a}},
		"expires now":           {list(entry("l1", "10.0.0.1:5001", `,"expires_at":"2027-01-01T12:00:00Z"`)), nil},
		"one expired":           {list(entry("l1", "10.0.0.1:5001", `,"expires_at":"2027-01-01T11:59:59Z"`), entry("l2", "10.0.0.1:5002", forever)), []lentBrowser{b}},
		"two":                   {list(first, entry("l2", "10.0.0.1:5002", "")), []lentBrowser{a, b}},
		"the same one twice":    {list(first, entry("l2", "10.0.0.1:5001", forever)), []lentBrowser{a}},
		"IPv6":                  {list(entry("l1", "[fd00::1]:5001", forever)), []lentBrowser{{"l1", "[fd00::1]:5001"}}},
		"other devices":         {list(`{"lease_id":"p","kind":"adb","endpoint":"nonsense","until_revoked":true,"expires_at":"x"}`, first), []lentBrowser{a}},
		"a newer Nexus":         {list(entry("l1", "10.0.0.1:5001", forever+`,"future":{"x":1}`)), []lentBrowser{a}},
	} {
		if got, err := activeBrowsers([]byte(c.file), now); err != nil || !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: %v, %v; want %v", name, got, err, c.want)
		}
	}
	// None of them leaves the good browser as the only choice.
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
		if got, err := activeBrowsers([]byte(file), now); err == nil || got != nil {
			t.Errorf("%s: %v, %v", name, got, err)
		}
	}
}

// Which address a run uses shows in the listener that it connects to.
func TestWhereTheAddressComesFrom(t *testing.T) {
	dir := t.TempDir()
	listeners := map[string]net.Listener{}
	address := func(name string) string {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { l.Close() })
		listeners[name] = l
		return l.Addr().String()
	}
	file := func(name string) string {
		path := filepath.Join(dir, name)
		text := `{"revision":"2","endpoints":[{"lease_id":"l","kind":"browser","endpoint":"` + address(name) + `","until_revoked":true}]}`
		if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	option, variable, nexus, adjutant := address("option"), address("variable"), file("nexus"), file("adjutant")
	missing := filepath.Join(dir, "missing")
	bad := filepath.Join(dir, "bad")
	if err := os.WriteFile(bad, []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}

	for _, c := range []struct {
		name string
		args []string
		env  map[string]string
		used string
		code int
	}{
		{"all", []string{"--endpoint", option, "snapshot"}, map[string]string{endpointEnv: variable, devicesEnv: nexus, adjutantDevicesEnv: adjutant}, "option", exitLost},
		{"the option last", []string{"snapshot", "--endpoint", option}, map[string]string{endpointEnv: variable, devicesEnv: bad}, "option", exitLost},
		{"no option", []string{"snapshot"}, map[string]string{endpointEnv: variable, devicesEnv: nexus}, "variable", exitLost},
		{"lists only", []string{"snapshot"}, map[string]string{devicesEnv: nexus, adjutantDevicesEnv: adjutant}, "nexus", exitLost},
		{"Adjutant's list", []string{"snapshot"}, map[string]string{adjutantDevicesEnv: adjutant}, "adjutant", exitLost},
		// What is named but missing or bad has no replacement.
		{"missing list", []string{"snapshot"}, map[string]string{devicesEnv: missing, adjutantDevicesEnv: adjutant}, "", exitLost},
		{"bad list", []string{"snapshot"}, map[string]string{devicesEnv: bad, adjutantDevicesEnv: adjutant}, "", exitLost},
		{"bad variable", []string{"snapshot"}, map[string]string{endpointEnv: "localhost:1", devicesEnv: nexus}, "", exitUsage},
		{"empty option", []string{"--endpoint", "", "snapshot"}, map[string]string{endpointEnv: variable, devicesEnv: nexus}, "", exitUsage},
	} {
		// Hanging up is no hello, so a run that connects ends with exitLost.
		used := make(chan string, len(listeners))
		for name, l := range listeners {
			l.(*net.TCPListener).SetDeadline(time.Time{})
			go func() {
				conn, err := l.Accept()
				if err != nil {
					used <- ""
					return
				}
				conn.Close()
				used <- name
			}()
		}
		var stdout, stderr bytes.Buffer
		code := run(t.Context(), c.args, func(k string) string { return c.env[k] }, strings.NewReader(""), &stdout, &stderr)
		var out output
		if err := json.Unmarshal(stdout.Bytes(), &out); err != nil {
			t.Fatalf("%s: %v: %q", c.name, err, stdout.String())
		}
		for _, l := range listeners {
			l.(*net.TCPListener).SetDeadline(time.Now().Add(20 * time.Millisecond))
		}
		got := ""
		for range listeners {
			got += <-used
		}
		if got != c.used || code != c.code || out.OK || out.Error == nil || !out.Error.NotExecuted {
			t.Errorf("%s: used %q, exit code %d, %s", c.name, got, code, stdout.String())
		}
	}
}

func TestSeveralBrowsers(t *testing.T) {
	path := filepath.Join(t.TempDir(), "endpoints.json")
	if err := os.WriteFile(path, []byte(`{"revision":"3","endpoints":[
		{"lease_id":"l1","kind":"browser","endpoint":"127.0.0.1:1","until_revoked":true},
		{"lease_id":"l2","kind":"browser","endpoint":"127.0.0.1:2"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	env := func(k string) string { return map[string]string{devicesEnv: path}[k] }
	picture := filepath.Join(t.TempDir(), "x.png")
	for _, args := range [][]string{{"snapshot", "--request-id", "r"}, {"screenshot", "--output", picture, "--request-id", "r"}} {
		var stdout, stderr bytes.Buffer
		code := run(t.Context(), args, env, strings.NewReader(""), &stdout, &stderr)
		var out output
		if err := json.Unmarshal(stdout.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		if code != exitUsage || out.OK || out.Error.Code != "USAGE" || out.Effects != "none" || out.RequestID != "r" ||
			!reflect.DeepEqual(out.Browsers, []lentBrowser{{"l1", "127.0.0.1:1"}, {"l2", "127.0.0.1:2"}}) ||
			!strings.Contains(out.Error.Message, "l1 at 127.0.0.1:1, l2 at 127.0.0.1:2") {
			t.Errorf("%v: exit code %d, %s", args, code, stdout.String())
		}
	}
}
