// SPDX-License-Identifier: Apache-2.0

package androiddevice

import (
	"context"
	"encoding/xml"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
)

// device is a phone over adb. Everything happens as a person would do it: by what
// the screen shows, and with taps.
type device struct{ serial, app string }

func (d device) try(args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "adb", append([]string{"-s", d.serial}, args...)...).CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func (d device) adb(t *testing.T, args ...string) string {
	t.Helper()
	out, err := d.try(args...)
	if err != nil {
		t.Fatalf("adb %s: %v: %s", args[0], err, out)
	}
	return out
}

func (d device) sh(command string) string { out, _ := d.try("shell", command); return out }

type node struct {
	Text    string `xml:"text,attr"`
	Desc    string `xml:"content-desc,attr"`
	Class   string `xml:"class,attr"`
	Package string `xml:"package,attr"`
	Bounds  string `xml:"bounds,attr"`
	Nodes   []node `xml:"node"`
}

var bounds = regexp.MustCompile(`^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$`)

func (n node) center() (x, y int, ok bool) {
	m := bounds.FindStringSubmatch(n.Bounds)
	if m == nil {
		return 0, 0, false
	}
	v := make([]int, 4)
	for i := range v {
		v[i], _ = strconv.Atoi(m[i+1])
	}
	return (v[0] + v[2]) / 2, (v[1] + v[3]) / 2, v[2] > v[0] && v[3] > v[1]
}

// screen lists what is on the screen; empty when Android can't say.
func (d device) screen() (all []node) {
	out, err := d.try("exec-out", "uiautomator dump /dev/tty 2>/dev/null")
	start, end := strings.Index(out, "<hierarchy"), strings.LastIndex(out, "</hierarchy>")
	if err != nil || start < 0 || end < start {
		return nil
	}
	var root node
	if xml.Unmarshal([]byte(out[start:end+len("</hierarchy>")]), &root) != nil {
		return nil
	}
	var walk func(n node)
	walk = func(n node) {
		all = append(all, n)
		for _, c := range n.Nodes {
			walk(c)
		}
	}
	walk(root)
	return all
}

func text(all []node) string {
	var b strings.Builder
	for _, n := range all {
		for _, s := range []string{n.Text, n.Desc} {
			if s != "" {
				b.WriteString(s + " | ")
			}
		}
	}
	return b.String()
}

func find(all []node, match func(node) bool) (node, bool) {
	for _, n := range all {
		if _, _, ok := n.center(); ok && match(n) {
			return n, true
		}
	}
	return node{}, false
}

// named matches what a node says, as a regular expression over all of it.
func named(pattern string) func(node) bool {
	re := regexp.MustCompile(`(?is)^\s*(?:` + pattern + `)\s*$`)
	return func(n node) bool {
		return n.Text != "" && re.MatchString(n.Text) || n.Desc != "" && re.MatchString(n.Desc)
	}
}

func (d device) tapNode(n node) {
	x, y, _ := n.center()
	d.sh(fmt.Sprintf("input tap %d %d", x, y))
}

// tap waits for something on the screen and taps it.
func (d device) tap(t *testing.T, pattern string) {
	t.Helper()
	d.tapNode(d.see(t, pattern))
}

func (d device) see(t *testing.T, pattern string) (found node) {
	t.Helper()
	var last []node
	d.wait(t, "“"+pattern+"” on the screen", 30*time.Second, func() (ok bool) {
		if s := d.screen(); s != nil {
			last = s
		}
		found, ok = find(last, named(pattern))
		return ok
	}, func() string { return text(last) })
	return found
}

func (d device) wait(t *testing.T, what string, limit time.Duration, f func() bool, more ...func() string) {
	t.Helper()
	for end := time.Now().Add(limit); time.Now().Before(end); time.Sleep(400 * time.Millisecond) {
		if f() {
			return
		}
	}
	for _, m := range more {
		what += "; there is: " + m()
	}
	d.shot("failed-" + strings.ReplaceAll(t.Name(), "/", "-"))
	t.Fatalf("timed out: %s", what)
}

// focus is the window in front.
func (d device) focus() string {
	return d.sh("dumpsys window | grep mCurrentFocus")
}

func (d device) inFront(t *testing.T, part string) {
	t.Helper()
	d.wait(t, part+" in front", 20*time.Second, func() bool { return strings.Contains(d.focus(), part) }, d.focus)
}

// shot saves a screenshot in SCOPE_PARITY_SHOTS.
func (d device) shot(name string) {
	dir := os.Getenv("SCOPE_PARITY_SHOTS")
	if dir == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if png, err := exec.CommandContext(ctx, "adb", "-s", d.serial, "exec-out", "screencap", "-p").Output(); err == nil {
		os.WriteFile(filepath.Join(dir, name+".png"), png, 0o600)
	}
}

func (d device) launch() { d.sh("am start -W -n " + d.app + "/com.workfort.app.MainActivity") }
func (d device) stop()   { d.sh("am force-stop " + d.app) }

// leave goes back to the app's main window. A window that is still opening misses
// the key.
func (d device) leave(t *testing.T) {
	t.Helper()
	d.wait(t, "the main window", 20*time.Second, func() bool {
		if strings.Contains(d.focus(), d.app+"/com.workfort.app.MainActivity") {
			return true
		}
		d.sh("input keyevent 4")
		time.Sleep(time.Second)
		return false
	}, d.focus)
}
