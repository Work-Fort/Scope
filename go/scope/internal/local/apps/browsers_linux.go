// SPDX-License-Identifier: Apache-2.0

package apps

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
)

// command is exec.Command with the environment for other programs. The program is
// looked for in that environment's PATH, never in an AppImage's own folder.
func command(name string, args ...string) *exec.Cmd {
	env := withoutAppImage(os.Environ())
	cmd := &exec.Cmd{Path: name, Args: append([]string{name}, args...), Env: env}
	if strings.Contains(name, "/") {
		return cmd
	}
	cmd.Err = exec.ErrNotFound
	for _, e := range env {
		dirs, ok := strings.CutPrefix(e, "PATH=")
		if !ok {
			continue
		}
		for _, dir := range filepath.SplitList(dirs) {
			if !filepath.IsAbs(dir) {
				continue
			}
			if p, err := exec.LookPath(filepath.Join(dir, name)); err == nil {
				cmd.Path, cmd.Err = p, nil
				return cmd
			}
		}
	}
	return cmd
}

// defaultEntry is the desktop ID of the default browser.
func defaultEntry(ctx context.Context) string {
	out, ok := outputWithin(ctx, lookupTimeout, command("xdg-settings", "get", "default-web-browser"))
	if !ok {
		return ""
	}
	return strings.TrimSpace(string(out))
}

func desktopEntries(defaultID string) []desktopEntry {
	return scanDesktop(dataDirs(os.Getenv("HOME"), os.Getenv("XDG_DATA_HOME"), os.Getenv("XDG_DATA_DIRS")), defaultID)
}

func scanBrowsers(ctx context.Context) (found []string, defaultID string) {
	entry := defaultEntry(ctx)
	for _, e := range desktopEntries(entry) {
		found = append(found, e.id)
	}
	return found, browserOfDesktopID(entry)
}

func openBrowser(ctx context.Context, id, name, url string) error {
	for _, e := range desktopEntries(defaultEntry(ctx)) {
		if e.id != id {
			continue
		}
		argv := execArgv(e.exec, url)
		if argv == nil {
			return notStarted(name)
		}
		cmd := command(argv[0], argv[1:]...)
		// Its own process group: it outlives us.
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		if cmd.Start() != nil {
			return notStarted(name)
		}
		go func() { _ = cmd.Wait() }()
		return nil
	}
	return notInstalled(name)
}
