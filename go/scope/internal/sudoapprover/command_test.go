// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"
)

func cmdOf(argv ...string) Submit { return Submit{Argv: argv, Cwd: "/"} }

func scriptOf(text string) Submit { return Submit{Script: &text, Cwd: "/"} }

func mustPrepare(t *testing.T, s Submit) *prepared {
	t.Helper()
	p, err := prepare(s, me(), nil)
	if err != nil {
		t.Fatalf("%q: %v", s.Argv, err)
	}
	return p
}

// putFile writes a file of exactly this mode.
func putFile(t *testing.T, path, text string, mode os.FileMode) string {
	t.Helper()
	check(t, os.MkdirAll(filepath.Dir(path), 0o755))
	check(t, os.WriteFile(path, []byte(text), mode))
	check(t, os.Chmod(path, mode))
	return path
}

func putLink(t *testing.T, target, path string) string {
	t.Helper()
	check(t, os.Symlink(target, path))
	return path
}

func allWarnings(p *prepared) string { return strings.Join(p.warnings, "; ") }

func TestPlainCommandsMayBeApprovedInline(t *testing.T) {
	t.Parallel()
	p := mustPrepare(t, cmdOf("true", "a b"))
	if !p.plain || !filepath.IsAbs(p.target.RunPath) {
		t.Fatalf("%+v", p)
	}
	for _, argv := range [][]string{{"bash", "-c", "true"}, {"env", "true"}, {"true", "a\nb"}, {"true", "a\u202eb"}, {"true", "п"}} {
		if mustPrepare(t, cmdOf(argv...)).plain {
			t.Errorf("%q is plain", argv)
		}
	}
}

func TestWarningsNameTheReason(t *testing.T) {
	t.Parallel()
	open := putFile(t, tempDir(t)+"/f", "", 0o666)
	for _, c := range []struct {
		argv []string
		want string
	}{
		{[]string{"sh", "-c", "x"}, "shell"}, {[]string{"find", "/", "-delete"}, "other programs"},
		{[]string{"true", "a\u200b"}, "invisible"}, {[]string{"true", open}, "can be changed"},
		{[]string{"true", "--from=" + open}, "can be changed"},
	} {
		if got := allWarnings(mustPrepare(t, cmdOf(c.argv...))); !strings.Contains(got, c.want) {
			t.Errorf("%q: %q", c.argv, got)
		}
	}
}

func TestPowerCommandsAreWarnedAboutAndNeedReview(t *testing.T) {
	t.Parallel()
	dir := tempDir(t)
	program := func(name string) string { return putFile(t, dir+"/"+name, name, 0o755) }
	systemctl, rtcwake, shutdown := program("systemctl"), program("rtcwake"), program("shutdown")
	reboot := putLink(t, systemctl, dir+"/reboot") // As systemd installs it.
	for _, c := range []struct {
		argv []string
		does string
	}{
		{[]string{rtcwake, "-m", "off", "-s", "60"}, "powers off"}, {[]string{rtcwake, "-m", "mem"}, "to sleep"},
		{[]string{shutdown, "-h", "now"}, "powers off"}, {[]string{reboot}, "restarts"}, {[]string{systemctl, "reboot"}, "restarts"},
	} {
		p := mustPrepare(t, cmdOf(c.argv...))
		if p.plain || len(p.warnings) != 1 || !strings.Contains(p.warnings[0], c.does) {
			t.Errorf("%q: %+v", c.argv, p)
		}
	}
	for _, argv := range [][]string{{rtcwake, "-m", "show"}, {systemctl, "restart", "nginx"}} {
		if p := mustPrepare(t, cmdOf(argv...)); !p.plain || len(p.warnings) != 0 {
			t.Errorf("%q: %+v", argv, p)
		}
	}
	p := mustPrepare(t, scriptOf("#!/bin/sh\nsync\nrtcwake -m off -s 60\n"))
	if p.plain || len(p.warnings) != 1 || !strings.Contains(p.warnings[0], "powers off") || !strings.Contains(p.warnings[0], "`rtcwake -m off -s 60`") {
		t.Errorf("%+v", p)
	}
}

// openFolder is one that anyone can write to.
func openFolder(t *testing.T) string {
	t.Helper()
	dir := tempDir(t)
	check(t, os.Chmod(dir, 0o777))
	return dir
}

func fileWarning(t *testing.T, arg string) string {
	t.Helper()
	p := mustPrepare(t, cmdOf("true", arg))
	if p.plain != (len(p.warnings) == 0) {
		t.Errorf("%s: %+v", arg, p)
	}
	return allWarnings(p)
}

func TestAFileThatDoesNotExistYetIsWarnedAbout(t *testing.T) {
	t.Parallel()
	open := openFolder(t)
	// Anyone can create files in a sticky folder too.
	for _, name := range []string{open + "/x.conf", open + "/no/such/folder/x.conf", open + "/no/../../x.conf", "/tmp/no-such-file-here"} {
		if got := fileWarning(t, name); !strings.Contains(got, "can be created") {
			t.Errorf("%s: %q", name, got)
		}
	}
	for _, safe := range []string{"/etc/no-such-file", "no/such", "s/a/b/", "restart"} {
		if got := fileWarning(t, safe); got != "" {
			t.Errorf("%s: %q", safe, got)
		}
	}
}

func TestAPathInsideAnArgumentIsWarnedAbout(t *testing.T) {
	t.Parallel()
	open := openFolder(t)
	putFile(t, open+"/there", "", 0o644)
	for _, file := range []string{"there", "missing"} {
		path := open + "/" + file
		for _, arg := range []string{"-f" + path, "-f" + path[1:], "@" + path, "@" + path[1:], "file://" + path, "--from=" + path,
			"--from=@" + path[1:], "/etc/hosts:" + path, "ssh -i " + path} {
			if got := fileWarning(t, arg); !strings.Contains(got, "by others") {
				t.Errorf("%s: %q", arg, got)
			}
		}
	}
	if got := fileWarning(t, "-f/etc/hosts"); got != "" {
		t.Error(got)
	}
}

func TestASymlinkOthersCanRepointIsWarnedAbout(t *testing.T) {
	t.Parallel()
	open, safe := openFolder(t), tempDir(t)
	check(t, os.Mkdir(open+"/dir", 0o755))
	for _, c := range [][2]string{
		{putLink(t, "/etc/passwd", open+"/link"), "can be changed"},
		{open + "/dir/../../../etc/hosts", "can be changed"}, // The folder before .. could become a link.
		{putLink(t, open+"/missing", safe+"/link"), "can be created"},
	} {
		if got := fileWarning(t, c[0]); !strings.Contains(got, c[1]) {
			t.Errorf("%s: %q", c[0], got)
		}
	}
	if got := fileWarning(t, putLink(t, "/etc/passwd", safe+"/fine")); got != "" {
		t.Error(got)
	}
}

// ownFolders are the approver's folders state, jobs and plans, in a safe folder.
func ownFolders(t *testing.T) string {
	t.Helper()
	root := tempDir(t)
	putFile(t, root+"/state/job-state/deploy.json", "{}", 0o644)
	putFile(t, root+"/jobs/deploy.toml", "", 0o644)
	putFile(t, root+"/conf/my.toml", "", 0o644)
	check(t, os.Mkdir(root+"/other", 0o755))
	return root
}

// ownWarning: arg in the folder cwd is warned about as the approver's own.
func ownWarning(t *testing.T, root, cwd, arg string) bool {
	t.Helper()
	p, err := prepare(Submit{Argv: []string{"rm", arg}, Cwd: cwd}, me(),
		[]string{root + "/state", root + "/jobs", root + "/plans", root + "/conf/my.toml"})
	check(t, err)
	if p.plain != (len(p.warnings) == 0) {
		t.Errorf("%s: %+v", arg, p)
	}
	return strings.Contains(allWarnings(p), "the sudo approver")
}

// wantOwn checks ownWarning for each argument.
func wantOwn(t *testing.T, want bool, root, cwd string, args ...string) {
	t.Helper()
	for _, arg := range args {
		if ownWarning(t, root, cwd, arg) != want {
			t.Errorf("%s in %s: want %v", arg, cwd, want)
		}
	}
}

func TestAPathInTheApproversFoldersIsWarnedAbout(t *testing.T) {
	t.Parallel()
	root := ownFolders(t)
	for _, file := range []string{"state", "state/", "state/job-state/deploy.json", "state/job-state/missing.json",
		"state/no/such/../file", "state/job-state", "jobs/deploy.toml", "conf/my.toml",
		"plans/x", // This folder doesn't exist yet.
		"other/../jobs/deploy.toml", "missing/../jobs/deploy.toml"} {
		path := root + "/" + file
		wantOwn(t, true, root, "/", path, path[1:], "-f"+path, "-f"+path[1:], "-rf"+path, "--file="+path, "--file="+path[1:],
			"of="+path, "@"+path, "file://"+path, "/etc/hosts:"+path)
		wantOwn(t, true, root, root, file)
	}
	wantOwn(t, false, root, "/", root+"/other/x", root+"/state2/x", root+"/jobs.toml")
	wantOwn(t, true, root, "/", root+"/state/../../x")
	wantOwn(t, false, root, root, "restart")
}

func TestASymlinkToTheApproversFoldersIsWarnedAbout(t *testing.T) {
	t.Parallel()
	root := ownFolders(t)
	putLink(t, "../state/job-state/deploy.json", root+"/other/file")
	putLink(t, root+"/jobs", root+"/other/folder")
	putLink(t, "folder", root+"/other/twice")
	putLink(t, "/etc/passwd", root+"/state/out")
	wantOwn(t, true, root, "/", root+"/other/file", root+"/other/folder/deploy.toml", root+"/other/folder/missing.toml",
		root+"/other/twice/deploy.toml",
		root+"/state/out") // rm removes the link, not what it leads to.
	// The folder of the approver is a link: both it and its target count.
	putLink(t, "other", root+"/plans")
	wantOwn(t, true, root, "/", root+"/plans", root+"/plans/x", root+"/other/x")
	// For the service this leads elsewhere than for the command.
	wantOwn(t, true, root, root, "/proc/self/cwd/state/x", "/proc/thread-self/root/x")
	wantOwn(t, false, root, "/", "/proc/self/status")
}

func TestAFolderAboveTheApproversFilesIsWarnedAbout(t *testing.T) {
	t.Parallel()
	root := ownFolders(t)
	putLink(t, root, root+"/other/up")
	wantOwn(t, true, root, "/", "/", "//", "/.", "-C/", "-xC/", "--root=/", "file:///", ".", "tmp/..",
		root, root+"/", root+"/conf", root+"/state/..", root+"/other/up", "-C"+root, "--root="+root)
	wantOwn(t, true, root, root, ".", "./", "conf", "conf/", "other/..")
	wantOwn(t, true, root, root+"/other", "..")
	wantOwn(t, true, root, root+"/conf", ".")
	wantOwn(t, false, root, "/", "/etc/hosts", "nginx", "web/", "web/.", "https://example.com/")
	wantOwn(t, false, root, root, "other", "other/", "conf/my.toml.bak")
	// Running there.
	wantOwn(t, true, root, root+"/state", "deploy.json")
	wantOwn(t, true, root, root+"/state/job-state", "deploy.json")
	wantOwn(t, true, root, root+"/jobs", "deploy.json")
	wantOwn(t, false, root, root+"/other", "deploy.json")
}

func TestAFolderAboveALinkToTheApproversFilesIsWarnedAbout(t *testing.T) {
	t.Parallel()
	root := ownFolders(t)
	check(t, os.MkdirAll(root+"/links/deep", 0o755))
	putLink(t, root+"/state", root+"/links/deep/lib")
	for name, want := range map[string]bool{"links": true, "links/deep": true, "links/deep/lib": true, "state": true,
		"links/deep/x": false, "links/deep/lib/x": false, "other": false} {
		p, err := prepare(cmdOf("rm", root+"/"+name), me(), []string{root + "/links/deep/lib/approver"})
		check(t, err)
		if p.plain == want {
			t.Errorf("%s: %+v", name, p)
		}
	}
}

func TestAFolderOthersCanChangeIsWarnedAbout(t *testing.T) {
	t.Parallel()
	open := openFolder(t)
	for _, s := range []Submit{cmdOf("true"), scriptOf("#!/bin/sh\ntrue\n")} {
		s.Cwd = open
		if p := mustPrepare(t, s); p.plain || !strings.Contains(allWarnings(p), "The folder") {
			t.Errorf("%+v", p)
		}
	}
	if !mustPrepare(t, cmdOf("true")).plain {
		t.Error("not plain in /")
	}
}

func TestAProgramOthersCanChangeIsRefused(t *testing.T) {
	t.Parallel()
	file := putFile(t, tempDir(t)+"/tool", "#!/bin/sh\n", 0o777)
	if _, err := prepare(cmdOf(file), me(), nil); err == nil || !strings.Contains(err.Error(), "--script") {
		t.Error(err)
	}
	check(t, os.Chmod(file, 0o755))
	mustPrepare(t, cmdOf(file))
}

func TestASymlinkKeepsTheNameItIsCalledBy(t *testing.T) {
	t.Parallel()
	dir := tempDir(t)
	link := putLink(t, "/usr/bin/true", dir+"/applet")
	real, err := filepath.EvalSymlinks("/usr/bin/true")
	check(t, err)
	if p := mustPrepare(t, cmdOf(link)).target; p.RunPath != link || p.Executable != real {
		t.Errorf("%+v", p)
	}
	// Others could point this one elsewhere, so the program itself is run.
	check(t, os.Chmod(dir, 0o777))
	if p := mustPrepare(t, cmdOf(link)).target; p.RunPath != p.Executable {
		t.Errorf("%+v", p)
	}
}

func TestScriptsNeedAClearInterpreter(t *testing.T) {
	t.Parallel()
	if p := mustPrepare(t, scriptOf("#!/usr/bin/env bash\ntrue\n")); p.plain || filepath.Base(p.target.RunPath) != "bash" {
		t.Errorf("%+v", p)
	}
	if p := mustPrepare(t, scriptOf("#! /bin/sh  -e u\ntrue")); p.interpreterArg == nil || *p.interpreterArg != "-e u" {
		t.Errorf("%+v", p)
	}
	for _, bad := range []string{"", "true", "#!bash\n", "#!/bin/sh\r\n", "#!/usr/bin/env -S sh -e\n", "#!/bin/sh\n\x00"} {
		if _, err := prepare(scriptOf(bad), me(), nil); err == nil {
			t.Errorf("%q is accepted", bad)
		}
	}
	const start = "#!/bin/sh\n"
	fits := start + strings.Repeat("#", 1024*1024-len(start))
	mustPrepare(t, scriptOf(fits))
	if _, err := prepare(scriptOf(fits+"#"), me(), nil); err == nil || !strings.Contains(err.Error(), "1 MiB") || !strings.Contains(err.Error(), "split") {
		t.Error(err)
	}
}

func TestRefusesMalformedSubmissions(t *testing.T) {
	t.Parallel()
	bad := []Submit{cmdOf(), cmdOf(""), cmdOf("true", "a\x00b"), cmdOf("no-such-program-here"), cmdOf("true", strings.Repeat("x", maxArgv))}
	for _, c := range [][2]string{{"relative", "a"}, {"/no/such", "a"}, {"/", "a b"}, {"/", ""}} {
		bad = append(bad, Submit{Argv: []string{"true"}, Cwd: c[0], NotifyAgentID: &c[1]})
	}
	for _, s := range bad {
		if _, err := prepare(s, me(), nil); err == nil {
			t.Errorf("%.80q in %s is accepted", s.Argv, s.Cwd)
		}
	}
}

// Power.

func wantPower(t *testing.T, does string, lines ...string) {
	t.Helper()
	for _, line := range lines {
		words := strings.Split(line, " ")
		text := powerWarning(words[0], words[1:])
		if does == "" && text != "" || does != "" && (!strings.Contains(text, does) || !strings.HasSuffix(text, ": `"+line+"`")) {
			t.Errorf("%s: %q, want %q", line, text, does)
		}
	}
}

func TestRtcwakeGoesByItsMode(t *testing.T) {
	t.Parallel()
	wantPower(t, powerOff, "rtcwake -m off -s 60", "/usr/bin/rtcwake -s 60 -moff", "rtcwake -um off -s 60", "rtcwake --mode=off -s 60",
		"rtcwake --mode off -s 60", "rtcwake --mo off -s 60", "rtcwake -m no -m off -s 60")
	wantPower(t, hibernates, "rtcwake -m disk -s 60")
	wantPower(t, suspends, "rtcwake -m mem", "rtcwake -m standby -s 60", "rtcwake -m freeze -s 60", "rtcwake -s 60")
	wantPower(t, "can power off", "rtcwake -m new-mode -s 60")
	wantPower(t, "", "rtcwake -m show", "rtcwake -m no -s 60", "rtcwake -m on -s 60", "rtcwake --mode=disable", "rtcwake -m off -m show",
		"rtcwake -n -m off -s 60", "rtcwake --list-modes")
}

func TestShutdownAndItsRelatives(t *testing.T) {
	t.Parallel()
	wantPower(t, powerOff, "shutdown", "shutdown -h now", "poweroff", "reboot -p", "init 0", "telinit 0")
	wantPower(t, reboots, "shutdown -r +5", "shutdown -hr now", "poweroff --reboot", "reboot", "/sbin/reboot -f", "init 6", "telinit -t 5 6")
	wantPower(t, halts, "shutdown -H now", "halt")
	wantPower(t, kexecs, "kexec -e")
	wantPower(t, kexecLoads, "kexec -l /boot/vmlinuz")
	wantPower(t, "", "shutdown -c", "shutdown -k now", "shutdown --show", "reboot -w", "poweroff --help", "kexec --status", "init 3",
		"telinit q", "true reboot")
}

func TestSystemctlAndLoginctl(t *testing.T) {
	t.Parallel()
	wantPower(t, powerOff, "systemctl poweroff", "systemctl start poweroff.target", "loginctl poweroff")
	wantPower(t, reboots, "systemctl reboot", "systemctl -i --no-wall reboot", "systemctl --when=+1h reboot", "systemctl isolate reboot")
	wantPower(t, halts, "systemctl halt")
	wantPower(t, suspends, "systemctl suspend", "systemctl start systemd-suspend.service", "loginctl suspend")
	wantPower(t, hibernates, "systemctl hibernate")
	wantPower(t, hybridSleeps, "systemctl hybrid-sleep")
	wantPower(t, thenHibernates, "systemctl suspend-then-hibernate")
	wantPower(t, kexecs, "systemctl kexec")
	wantPower(t, softReboots, "systemctl soft-reboot")
	wantPower(t, "", "systemctl", "systemctl restart nginx", "systemctl start reboot", "systemctl status reboot.target",
		"systemctl -t reboot list-units", "systemctl --dry-run reboot", "systemctl --when=cancel reboot", "loginctl list-sessions")
}

func TestThePowerCommandIsShownShortAndVisibly(t *testing.T) {
	t.Parallel()
	text := powerWarning("shutdown", []string{"now", "a\n\u202e" + strings.Repeat("x", 500)})
	if anyHidden(text) || utf8.RuneCountInString(text) >= 200 || !strings.HasSuffix(text, "…`") {
		t.Error(text)
	}
}

func TestFindsPowerCommandsInScripts(t *testing.T) {
	t.Parallel()
	one := func(script string, shell bool, does string) {
		t.Helper()
		found := scriptPowerWarnings(script, shell)
		if does == "" && len(found) != 0 || does != "" && (len(found) != 1 || !strings.Contains(found[0], does)) {
			t.Errorf("%s: %q, want %q", script, found, does)
		}
	}
	for _, c := range [][2]string{
		{"rtcwake -m off -s 60", powerOff}, {"sync && /usr/sbin/rtcwake \\\n  -m off -s 60", powerOff},
		{"if true; then poweroff; fi", powerOff}, {"LANG=C sudo -n reboot", reboots}, {"(sleep 5; shutdown -r now) &", reboots},
		{"timeout 5 systemctl 'reboot'", reboots}, {"bash -c 'sync; systemctl poweroff'", powerOff},
		{"sudo sh -c \"rtcwake -m mem -s 5\"", suspends}, {"trap 'reboot' EXIT", reboots}, {"x=$(poweroff)", powerOff},
		{"# reboot", ""}, {"echo reboot", ""}, {"echo 'now; reboot'", ""}, {"rtcwake -m show", ""}, {"systemctl status reboot.target", ""},
		{"grep shutdown /var/log/syslog", ""}, {"reboot_needed=1", ""}, {"ls /sbin/reboot", ""},
	} {
		one("#!/bin/sh\n"+c[0]+"\n", true, c[1])
	}
	for _, c := range [][2]string{
		{`subprocess.run(["rtcwake", "-m", "off"])`, powerOff}, {"os.system('sync; poweroff')", powerOff},
		{"run('sh', '-c', 'poweroff')", powerOff},
		{"pool.shutdown()", ""}, {"reboot = True", ""}, {`print("don't reboot")`, ""}, {"é = 'é", ""},
	} {
		one(c[0], false, c[1])
	}
	// Each effect once.
	found := scriptPowerWarnings("#!/bin/sh\nreboot\nreboot -f\nrtcwake -m off -s 9\n", true)
	if len(found) != 2 || !strings.HasSuffix(found[0], "`reboot`") || !strings.HasSuffix(found[1], "`rtcwake -m off -s 9`") {
		t.Errorf("%q", found)
	}
}

func TestPathsInKeepsWholePaths(t *testing.T) {
	t.Parallel()
	if got := pathsIn("--from=/a/b"); !slices.ContainsFunc(got, func(p string) bool { return p == "/a/b" }) {
		t.Error(fmt.Sprint(got))
	}
}
