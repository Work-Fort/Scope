// SPDX-License-Identifier: Apache-2.0

//go:build linux

package deviced

import (
	"strings"
	"testing"
)

func TestEnrollInTerminal(t *testing.T) {
	t.Parallel()
	c, s := newComputer(t), newSentinel(t)
	talk := func(host, typed string, color bool) (int, string) {
		var out strings.Builder
		e, _ := c.enroller(s)
		code := EnrollInTerminal(t.Context(), e, Terminal{strings.NewReader(typed), &out, color}, host)
		return code, out.String()
	}
	const agree = "Code: \nHome Fort gets full control of this computer until it releases it.\nEnroll? [y/N] "
	try := func(name, host, typed string, color bool, code int, says string) {
		t.Helper()
		if gotCode, got := talk(host, typed, color); gotCode != code || got != says {
			t.Errorf("%s: %d %q", name, gotCode, got)
		}
	}
	try("wrong code", s.host(), "7K3M9QWX2RTC\n", false, 1, "Code: This code doesn't work. Check it, or ask for a new one.\n")
	try("no address", "http://home.example", testCode+"\n", false, 1, "Code: Can't connect to http://home.example.\n")
	try("no", s.host(), testCode+"\nn\n", false, 1, agree+"Not enrolled.\n")
	again := func() { s.do(func() { s.codes[testCode] = true }) }
	again()
	try("only enter", s.host(), testCode+"\n\n", false, 1, agree+"Not enrolled.\n")
	again()
	try("the input ends", s.host(), testCode+"\n", false, 1, agree+"\nNot enrolled.\n")
	again()
	try("yes", "", s.host()+"\n"+testCode+"\ny\n", true, 0, "Fort: "+agree+"\n\x1b[32mEnrolled.\x1b[0m Home Fort manages this computer now.\n")
	try("again", s.host(), testCode+"\ny\n", false, 1, "This computer is already managed by Home Fort. Only Home Fort can release it.\n")
}

func TestEnrollFromDesktop(t *testing.T) {
	t.Parallel()
	c, s := newComputer(t), newSentinel(t)
	ask := func(request string) (int, string) {
		var out strings.Builder
		e, _ := c.enroller(s)
		code := EnrollFromDesktop(t.Context(), e, Terminal{In: strings.NewReader(request), Out: &out})
		return code, out.String()
	}
	good := `{"host":"` + s.host() + `","code":"` + testCode + `","fort_id":"fort_home"}`
	for _, v := range []struct {
		name, request string
		code          int
		says          string
	}{
		{"nothing", "", 1, `{"outcome":"failed"}`},
		{"a command", `{"host":"x","code":"y","command":"id"}`, 1, `{"outcome":"failed"}`},
		{"two", good + good, 1, `{"outcome":"failed"}`},
		{"too long", strings.Repeat(" ", 20<<10) + good, 1, `{"outcome":"failed"}`},
		{"wrong code", `{"host":"` + s.host() + `","code":"7K3M9QWX2RTC"}`, 1, `{"outcome":"bad_code"}`},
		{"no Fort", `{"host":"127.0.0.1:1","code":"` + testCode + `"}`, 1, `{"outcome":"unreachable"}`},
		{"yes", good, 0, `{"outcome":"checking","fort_name":"Home Fort"}` + "\n" + `{"outcome":"enrolled","fort_name":"Home Fort"}`},
		{"again", good, 1, `{"outcome":"managed","fort_name":"Home Fort"}`},
	} {
		if v.name == "yes" {
			s.do(func() { s.dropConfirm = 1 })
		}
		if code, says := ask(v.request); code != v.code || says != v.says+"\n" {
			t.Errorf("%s: %d %q", v.name, code, says)
		}
	}
}
