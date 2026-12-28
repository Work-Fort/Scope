// SPDX-License-Identifier: Apache-2.0

package apps

import (
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"testing"
	"time"
)

const gameAddress = "http://game.localhost:8080/?t=a%20b&x=$(y)"

func TestRefusesOtherAddressesWithoutRepeatingThem(t *testing.T) {
	for _, bad := range []string{"file:///etc/passwd", "-http://x", "http://a b", "http://a\n", "http://a\x00", ""} {
		if err := openInBrowser(t.Context(), "firefox", bad); err == nil || err.Error() != "That address can't be opened in a browser." {
			t.Errorf("%q: %v", bad, err)
		}
	}
	if err := openInBrowser(t.Context(), "lynx", gameAddress); err == nil || err.Error() != "That browser isn't supported." {
		t.Error(err)
	}
}

func TestListsInTableOrderWithAFoundDefault(t *testing.T) {
	got := listBrowsers([]string{"safari", "chrome", "chrome"}, "firefox")
	if want := []Browser{{"chrome", "Google Chrome"}, {"safari", "Safari"}}; !slices.Equal(got.browsers, want) || got.defaultID != "" {
		t.Errorf("%+v", got)
	}
	if got := listBrowsers([]string{"chrome"}, "chrome"); got.defaultID != "chrome" {
		t.Errorf("%+v", got)
	}
}

func TestPlacesTheAddressAsOneArgument(t *testing.T) {
	const url = gameAddress
	for line, want := range map[string][]string{
		"firefox %u":         {"firefox", url},
		"chrome %U":          {"chrome", url},
		"opera":              {"opera", url},
		"x %F %i %c %k":      {"x", url},
		"x --url=%u 100%%":   {"x", "--url=" + url, "100%"},
		`"/opt/My B/run" %u`: {"/opt/My B/run", url},
		"flatpak run --file-forwarding com.google.Chrome @@u %U @@": {
			"flatpak", "run", "--file-forwarding", "com.google.Chrome", "@@u", url, "@@"},
		"":        nil,
		`x "open`: nil,
	} {
		if got := execArgv(line, url); !slices.Equal(got, want) {
			t.Errorf("%s: %q", line, got)
		}
	}
	if got := execArgv("%u", ""); got != nil {
		t.Errorf("%q", got)
	}
}

func TestFollowsTheQuotingRules(t *testing.T) {
	got, ok := splitExec(`"/opt/My Browser/run" "a\"b\$c\\d\e" "" x"y z"`)
	if want := []string{"/opt/My Browser/run", `a"b$c\d\e`, "", "xy z"}; !ok || !slices.Equal(got, want) {
		t.Errorf("%q", got)
	}
	if got := unescape(`a\sb\\\\c\`); got != `a b\\c\` {
		t.Errorf("%q", got)
	}
}

func TestReadsOnlyTheDesktopEntryGroup(t *testing.T) {
	text := "# c\n[Desktop Action new]\nExec=no\n[Desktop Entry]\nName=F\nExec = firefox %u\r\n" +
		"[Desktop Action private]\nExec=firefox --private-window %u\nHidden=true\n"
	if got := desktopExec(text); got != "firefox %u" {
		t.Errorf("%q", got)
	}
	for _, none := range []string{"[Desktop Entry]\nExec=x\nHidden=true\n", "[Desktop Action a]\nExec=x\n"} {
		if got := desktopExec(none); got != "" {
			t.Errorf("%q", got)
		}
	}
}

func TestScansDirectoriesByPrecedence(t *testing.T) {
	temp := t.TempDir()
	user, system := filepath.Join(temp, "user"), filepath.Join(temp, "system")
	write := func(dir, name, body string) {
		t.Helper()
		apps := filepath.Join(dir, "applications")
		if err := os.MkdirAll(apps, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(apps, name), []byte("[Desktop Entry]\n"+body+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write(system, "firefox.desktop", "Exec=system-firefox %u")
	write(user, "firefox.desktop", "Exec=user-firefox %u")
	write(system, "google-chrome.desktop", "Exec=chrome %U")
	write(user, "google-chrome.desktop", "Hidden=true")
	write(system, "com.google.Chrome.desktop", "Exec=flatpak-chrome")
	write(system, "org.mozilla.firefox.desktop", "Exec=flatpak-firefox")
	write(system, "other.desktop", "Exec=other")
	dirs := []string{user, system, filepath.Join(temp, "missing")}
	first := func(found []desktopEntry, id string) string {
		for _, e := range found {
			if e.id == id {
				return e.exec
			}
		}
		return ""
	}
	found := scanDesktop(dirs, "")
	if first(found, "firefox") != "user-firefox %u" || first(found, "chrome") != "flatpak-chrome" || first(found, "brave") != "" {
		t.Errorf("%v", found)
	}
	if found := scanDesktop(dirs, "org.mozilla.firefox.desktop"); first(found, "firefox") != "flatpak-firefox" {
		t.Errorf("%v", found)
	}
}

func TestStripsWhatAnAppImageAdded(t *testing.T) {
	mine := []string{"LD_LIBRARY_PATH=/mine"}
	if got := withoutAppImage(mine); !slices.Equal(got, mine) {
		t.Errorf("%v", got)
	}
	got := withoutAppImage([]string{
		"APPDIR=/tmp/app", "LD_LIBRARY_PATH=/tmp/app/usr/lib:/mine:", "GTK_PATH=/tmp/app/usr/lib/gtk", "OTHER=/tmp/apple",
	})
	if want := []string{"LD_LIBRARY_PATH=/mine", "OTHER=/tmp/apple"}; !slices.Equal(got, want) {
		t.Errorf("%v", got)
	}
	if got := withoutAppImage([]string{"APPIMAGE=/a", "LD_PRELOAD=x.so", "HOME=/h"}); !slices.Equal(got, []string{"HOME=/h"}) {
		t.Errorf("%v", got)
	}
}

func TestMapsBundleAndProgIDs(t *testing.T) {
	for progID, want := range map[string]string{
		"ChromeHTML": "chrome", "MSEdgeHTM": "edge", "FirefoxURL-308046B0AF4A39CB": "firefox", "BraveHTML": "brave",
		"VivaldiHTM.ABC": "vivaldi", "OperaStable": "opera", "IE.HTTP": "", "": "",
	} {
		if got := browserOfProgID(progID); got != want {
			t.Errorf("%s: %q", progID, got)
		}
	}
	if browserOfDesktopID("chromium_chromium.desktop") != "chromium" || browserOfDesktopID("epiphany.desktop") != "" {
		t.Error("desktop IDs")
	}
	for _, table := range [][]idOf{desktopIDs, windowsExes, progIDPrefixes} {
		for _, e := range table {
			if browserName(e.id) == "" {
				t.Errorf("%s has no name", e.id)
			}
		}
	}
}

func TestReadsTheDefaultFromLaunchServices(t *testing.T) {
	for data, want := range map[string]string{
		`[{"LSHandlerContentType":"public.html","LSHandlerRoleAll":"com.brave.browser"},
		  {"LSHandlerURLScheme":"HTTP","LSHandlerRoleAll":"org.mozilla.Firefox"}]`: "firefox",
		`[]`: "safari",
		`[{"LSHandlerURLScheme":"http","LSHandlerRoleAll":"a.b"}]`: "",
		`not json`: "",
	} {
		if got := defaultFromHandlers([]byte(data)); got != want {
			t.Errorf("%s: %q", data, got)
		}
	}
}

func TestReadsRegOutput(t *testing.T) {
	type value struct {
		text   string
		expand bool
	}
	for out, want := range map[string]value{
		"\r\nHKEY_CURRENT_USER\\Software\\x\r\n    (Standard)    REG_SZ    C:\\Program Files\\a.exe\r\n\r\n": {`C:\Program Files\a.exe`, false},
		`    ProgId    REG_EXPAND_SZ    %A%\b`: {`%A%\b`, true},
		"    (Default)    REG_SZ    ":          {},
		"ERROR: not found":                     {},
	} {
		if text, expand := regValue(out); (value{text, expand}) != want {
			t.Errorf("%q: %q %t", out, text, expand)
		}
	}
	get := func(name string) (string, bool) { return "C:", name == "A" }
	for in, want := range map[string]string{`%A%\b`: `C:\b`, "%B%A% 5%": "%BC: 5%", "plain": "plain"} {
		if got := expandVars(in, get); got != want {
			t.Errorf("%s: %q", in, got)
		}
	}
}

func TestBuildsTheDataDirectories(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Linux paths")
	}
	want := []string{
		"/h/.local/share", "/usr/local/share", "/usr/share", "/h/.local/share/flatpak/exports/share",
		"/var/lib/flatpak/exports/share", "/var/lib/snapd/desktop",
	}
	if got := dataDirs("/h", "", ""); !reflect.DeepEqual(got, want) {
		t.Errorf("%v", got)
	}
	if got := dataDirs("/h", "/d", "/a:rel:/b"); !slices.Equal(got[:3], []string{"/d", "/a", "/b"}) {
		t.Errorf("%v", got)
	}
}

func TestGivesUpOnASlowLookup(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("needs sh")
	}
	run := func(script string, timeout time.Duration) (string, bool) {
		out, ok := outputWithin(t.Context(), timeout, exec.Command("sh", "-c", script))
		return string(out), ok
	}
	if out, ok := run("echo ok", 10*time.Second); !ok || out != "ok\n" {
		t.Errorf("%q %t", out, ok)
	}
	for _, script := range []string{"exec sleep 20", "sleep 2 & echo ok"} {
		if _, ok := run(script, 200*time.Millisecond); ok {
			t.Errorf("%s: succeeded", script)
		}
	}
	if _, ok := run("exit 1", 10*time.Second); ok {
		t.Error("a failure counts as a success")
	}
}
