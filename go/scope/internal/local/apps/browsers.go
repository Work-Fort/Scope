// SPDX-License-Identifier: Apache-2.0

package apps

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"time"
	"unicode"
)

// Games are served at http://<label>.localhost:<port>, which Safari can't run,
// so the user may need another browser than the default. No address is ever
// logged or put into an error: it can hold a one-time ticket.
//
// The parsing is pure and compiled everywhere; the browsers_<system> files are
// the thin layer below it.

// Browser is an installed web browser.
type Browser struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type installedBrowsers struct {
	browsers  []Browser
	defaultID string // empty if the default is none of browsers
}

// browserTable has the stable ID and name of every known browser.
var browserTable = []Browser{
	{"chrome", "Google Chrome"},
	{"chromium", "Chromium"},
	{"edge", "Microsoft Edge"},
	{"firefox", "Firefox"},
	{"brave", "Brave"},
	{"vivaldi", "Vivaldi"},
	{"opera", "Opera"},
	{"safari", "Safari"},
}

// systemBrowsers finds the installed browsers of the known ones, in table order.
func systemBrowsers(ctx context.Context) installedBrowsers {
	return listBrowsers(scanBrowsers(ctx))
}

// openInBrowser opens url in the installed browser id, without waiting for it.
func openInBrowser(ctx context.Context, id, url string) error {
	if !isWebURL(url) {
		return errors.New("That address can't be opened in a browser.")
	}
	name := browserName(id)
	if name == "" {
		return errors.New("That browser isn't supported.")
	}
	return openBrowser(ctx, id, name, url)
}

func browserName(id string) string {
	for _, b := range browserTable {
		if b.ID == id {
			return b.Name
		}
	}
	return ""
}

func listBrowsers(found []string, defaultID string) installedBrowsers {
	out := installedBrowsers{browsers: []Browser{}}
	for _, b := range browserTable {
		if slices.Contains(found, b.ID) {
			out.browsers = append(out.browsers, b)
		}
	}
	if slices.Contains(found, defaultID) {
		out.defaultID = defaultID
	}
	return out
}

func isWebURL(url string) bool {
	return (strings.HasPrefix(url, "http://") || strings.HasPrefix(url, "https://")) && !hasSpaceOrControl(url)
}

func hasSpaceOrControl(s string) bool {
	return strings.ContainsFunc(s, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) })
}

func notInstalled(name string) error { return fmt.Errorf("%s isn't installed.", name) }

func notStarted(name string) error { return fmt.Errorf("Couldn't start %s.", name) }

// lookupTimeout is how long a lookup command may take.
const lookupTimeout = 3 * time.Second

// outputWithin returns the standard output of a command that succeeds within
// timeout. A grandchild may hold the pipe open past the child; that is given up on.
func outputWithin(ctx context.Context, timeout time.Duration, cmd *exec.Cmd) ([]byte, bool) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	limited := exec.CommandContext(ctx, cmd.Path, cmd.Args[1:]...)
	limited.Args, limited.Env, limited.SysProcAttr, limited.Err = cmd.Args, cmd.Env, cmd.SysProcAttr, cmd.Err
	limited.WaitDelay = timeout
	out, err := limited.Output()
	return out, err == nil
}

// Linux: desktop entries.

type idOf struct{ key, id string }

func lookup(table []idOf, match func(key string) bool) string {
	for _, e := range table {
		if match(e.key) {
			return e.id
		}
	}
	return ""
}

// desktopIDs are the desktop file IDs, each browser's preferred first.
var desktopIDs = []idOf{
	{"google-chrome.desktop", "chrome"},
	{"com.google.Chrome.desktop", "chrome"},
	{"chromium.desktop", "chromium"},
	{"chromium-browser.desktop", "chromium"},
	{"chromium_chromium.desktop", "chromium"},
	{"org.chromium.Chromium.desktop", "chromium"},
	{"microsoft-edge.desktop", "edge"},
	{"microsoft-edge-stable.desktop", "edge"},
	{"com.microsoft.Edge.desktop", "edge"},
	{"firefox.desktop", "firefox"},
	{"firefox-esr.desktop", "firefox"},
	{"firefox_firefox.desktop", "firefox"},
	{"org.mozilla.firefox.desktop", "firefox"},
	{"brave-browser.desktop", "brave"},
	{"brave_brave.desktop", "brave"},
	{"com.brave.Browser.desktop", "brave"},
	{"vivaldi-stable.desktop", "vivaldi"},
	{"vivaldi.desktop", "vivaldi"},
	{"com.vivaldi.Vivaldi.desktop", "vivaldi"},
	{"opera.desktop", "opera"},
	{"opera-stable.desktop", "opera"},
	{"opera_opera.desktop", "opera"},
	{"com.opera.Opera.desktop", "opera"},
}

func browserOfDesktopID(desktopID string) string {
	return lookup(desktopIDs, func(k string) bool { return k == desktopID })
}

// dataDirs are the data directories to scan, in order of precedence.
func dataDirs(home, dataHome, system string) []string {
	var dirs []string
	if strings.HasPrefix(dataHome, "/") {
		dirs = append(dirs, dataHome)
	} else if home != "" {
		dirs = append(dirs, filepath.Join(home, ".local/share"))
	}
	if system == "" {
		system = "/usr/local/share:/usr/share"
	}
	for d := range strings.SplitSeq(system, ":") {
		if strings.HasPrefix(d, "/") {
			dirs = append(dirs, d)
		}
	}
	if home != "" {
		dirs = append(dirs, filepath.Join(home, ".local/share/flatpak/exports/share"))
	}
	// Snap keeps its entries in <dir>/applications too.
	return append(dirs, "/var/lib/flatpak/exports/share", "/var/lib/snapd/desktop")
}

// desktopExec returns the Exec line of a usable entry: that of the
// [Desktop Entry] group, with the escapes of string values undone.
func desktopExec(text string) string {
	inEntry, line := false, ""
	for l := range strings.SplitSeq(text, "\n") {
		l = strings.TrimSpace(l)
		if strings.HasPrefix(l, "[") {
			inEntry = l == "[Desktop Entry]"
			continue
		}
		key, value, ok := strings.Cut(l, "=")
		if !ok || !inEntry {
			continue
		}
		key, value = strings.TrimSpace(key), strings.TrimSpace(value)
		if key == "Hidden" && value == "true" {
			return ""
		}
		if key == "Exec" {
			line = unescape(value)
		}
	}
	return line
}

func unescape(value string) string {
	var out strings.Builder
	for i := 0; i < len(value); i++ {
		if value[i] != '\\' || i+1 == len(value) {
			out.WriteByte(value[i])
			continue
		}
		i++
		switch value[i] {
		case 's':
			out.WriteByte(' ')
		case 'n':
			out.WriteByte('\n')
		case 't':
			out.WriteByte('\t')
		case 'r':
			out.WriteByte('\r')
		case '\\':
			out.WriteByte('\\')
		default:
			out.WriteByte('\\')
			out.WriteByte(value[i])
		}
	}
	return out.String()
}

// splitExec splits an Exec value into arguments by the desktop entry quoting
// rules. It reports false for an unterminated quote.
func splitExec(line string) ([]string, bool) {
	var args []string
	var arg []byte
	started := false
	flush := func() {
		if started {
			args = append(args, string(arg))
		}
		arg, started = nil, false
	}
	for i := 0; i < len(line); i++ {
		switch c := line[i]; c {
		case ' ', '\t', '\n':
			flush()
		case '"':
			started = true
			for i++; ; i++ {
				if i >= len(line) {
					return nil, false
				}
				if line[i] == '"' {
					break
				}
				if line[i] == '\\' {
					if i++; i >= len(line) {
						return nil, false
					}
					if !strings.ContainsRune("\"`$\\", rune(line[i])) {
						arg = append(arg, '\\')
					}
				}
				arg = append(arg, line[i])
			}
		default:
			started = true
			arg = append(arg, c)
		}
	}
	flush()
	return args, true
}

// execArgv returns the program and arguments that open url: %u and %U become
// the address (appended if there is neither), other field codes are dropped.
func execArgv(line, url string) []string {
	args, ok := splitExec(line)
	if !ok {
		return nil
	}
	var argv []string
	placed := false
	for _, arg := range args {
		var out strings.Builder
		dropped := false
		for i := 0; i < len(arg); i++ {
			if arg[i] != '%' {
				out.WriteByte(arg[i])
				continue
			}
			i++
			switch {
			case i < len(arg) && arg[i] == '%':
				out.WriteByte('%')
			case i < len(arg) && (arg[i] == 'u' || arg[i] == 'U'):
				out.WriteString(url)
				placed = true
			default:
				dropped = true
			}
		}
		if out.Len() > 0 || !dropped {
			argv = append(argv, out.String())
		}
	}
	if len(argv) == 0 || argv[0] == "" {
		return nil
	}
	if !placed {
		argv = append(argv, url)
	}
	return argv
}

type desktopEntry struct{ id, exec string }

// scanDesktop returns every usable known entry. The default entry comes first,
// so that variant is the one opened for its browser.
func scanDesktop(dirs []string, defaultEntry string) []desktopEntry {
	var out []desktopEntry
	add := func(e idOf) {
		if line := findExec(dirs, e.key); line != "" {
			out = append(out, desktopEntry{e.id, line})
		}
	}
	for _, e := range desktopIDs {
		if e.key == defaultEntry {
			add(e)
		}
	}
	for _, e := range desktopIDs {
		add(e)
	}
	return out
}

// findExec returns the Exec line of desktopID: the first file of that name decides.
func findExec(dirs []string, desktopID string) string {
	for _, dir := range dirs {
		if text, err := os.ReadFile(filepath.Join(dir, "applications", desktopID)); err == nil {
			return desktopExec(string(text))
		}
	}
	return ""
}

// bundleOnly are the variables that an AppImage sets for itself; loaderVars those
// that make another program load its libraries.
var (
	bundleOnly = []string{"APPDIR", "APPIMAGE", "ARGV0", "OWD", "GDK_BACKEND"}
	loaderVars = []string{
		"LD_LIBRARY_PATH", "LD_PRELOAD", "GTK_PATH", "GTK_EXE_PREFIX", "GTK_DATA_PREFIX",
		"GIO_MODULE_DIR", "GIO_EXTRA_MODULES", "GDK_PIXBUF_MODULE_FILE",
	}
)

// PlainEnv is env for programs that have nothing to do with this one.
func PlainEnv(env []string) []string { return withoutAppImage(env) }

// withoutAppImage returns the environment for other programs: what an AppImage
// adds to it must not reach them.
func withoutAppImage(env []string) []string {
	get := func(key string) string {
		for _, e := range env {
			if v, ok := strings.CutPrefix(e, key+"="); ok && v != "" {
				return v
			}
		}
		return ""
	}
	appDir := get("APPDIR")
	if appDir == "" && get("APPIMAGE") == "" {
		return env
	}
	appDir = strings.TrimRight(appDir, "/")
	inside := func(part string) bool {
		rest, ok := strings.CutPrefix(part, appDir)
		return ok && (rest == "" || rest[0] == '/')
	}
	out := []string{}
	for _, e := range env {
		key, value, _ := strings.Cut(e, "=")
		if slices.Contains(bundleOnly, key) {
			continue
		}
		if appDir == "" {
			if !slices.Contains(loaderVars, key) {
				out = append(out, e)
			}
			continue
		}
		// Drop only the bundle's entries, keeping what the user had.
		parts := strings.Split(value, ":")
		if !slices.ContainsFunc(parts, inside) {
			out = append(out, e)
			continue
		}
		parts = slices.DeleteFunc(parts, func(p string) bool { return p == "" || inside(p) })
		if len(parts) > 0 {
			out = append(out, key+"="+strings.Join(parts, ":"))
		}
	}
	return out
}

// macOS: bundle IDs and LaunchServices.

type macApp struct{ id, bundleID, app string }

var macApps = []macApp{
	{"chrome", "com.google.Chrome", "Google Chrome.app"},
	{"chromium", "org.chromium.Chromium", "Chromium.app"},
	{"edge", "com.microsoft.edgemac", "Microsoft Edge.app"},
	{"firefox", "org.mozilla.firefox", "Firefox.app"},
	{"brave", "com.brave.Browser", "Brave Browser.app"},
	{"vivaldi", "com.vivaldi.Vivaldi", "Vivaldi.app"},
	{"opera", "com.operasoftware.Opera", "Opera.app"},
	{"safari", "com.apple.Safari", "Safari.app"},
}

func browserOfBundleID(bundleID string) string {
	for _, m := range macApps {
		if strings.EqualFold(m.bundleID, bundleID) {
			return m.id
		}
	}
	return ""
}

// defaultFromHandlers reads the default browser from the LSHandlers array as
// JSON. Without an http entry it is Safari.
func defaultFromHandlers(data []byte) string {
	var handlers []map[string]any
	if json.Unmarshal(data, &handlers) != nil {
		return ""
	}
	for _, h := range handlers {
		if scheme, _ := h["LSHandlerURLScheme"].(string); strings.EqualFold(scheme, "http") {
			role, _ := h["LSHandlerRoleAll"].(string)
			return browserOfBundleID(role)
		}
	}
	return "safari"
}

// Windows: the registry, read through reg.exe.

var windowsExes = []idOf{
	{"chrome.exe", "chrome"},
	{"msedge.exe", "edge"},
	{"firefox.exe", "firefox"},
	{"brave.exe", "brave"},
	{"vivaldi.exe", "vivaldi"},
	{"opera.exe", "opera"},
}

var progIDPrefixes = []idOf{
	{"ChromeHTML", "chrome"},
	{"ChromiumHTM", "chromium"},
	{"MSEdgeHTM", "edge"},
	{"FirefoxURL", "firefox"},
	{"BraveHTML", "brave"},
	{"VivaldiHTM", "vivaldi"},
	{"Opera", "opera"},
}

func browserOfProgID(progID string) string {
	return lookup(progIDPrefixes, func(k string) bool { return strings.HasPrefix(progID, k) })
}

// regValue returns the one string value in the output of `reg query` with /v or
// /ve, and whether it has variables to expand. The name of the default value is
// translated, so only the type is looked for.
func regValue(output string) (value string, expand bool) {
	for line := range strings.SplitSeq(output, "\n") {
		if !strings.HasPrefix(line, "    ") {
			continue
		}
		for _, kind := range []string{"REG_SZ", "REG_EXPAND_SZ"} {
			if _, v, ok := strings.Cut(line, "    "+kind+"    "); ok {
				if v = strings.TrimSpace(v); v != "" {
					return v, kind == "REG_EXPAND_SZ"
				}
			}
		}
	}
	return "", false
}

// expandVars expands %NAME%; unknown names stay as they are.
func expandVars(value string, get func(string) (string, bool)) string {
	var out strings.Builder
	for {
		before, after, ok := strings.Cut(value, "%")
		out.WriteString(before)
		if !ok {
			return out.String()
		}
		name, tail, ok := strings.Cut(after, "%")
		if !ok {
			out.WriteString("%" + after)
			return out.String()
		}
		if found, known := get(name); known {
			out.WriteString(found)
			value = tail
		} else {
			// The closing % may open the next name.
			out.WriteString("%" + name)
			value = after[len(name):]
		}
	}
}
