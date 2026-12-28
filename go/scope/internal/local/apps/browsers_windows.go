// SPDX-License-Identifier: Apache-2.0

package apps

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"

	"golang.org/x/sys/windows"
)

// oemCodePage is CP_OEMCP: reg.exe writes in the OEM code page.
const oemCodePage = 1

func decodeOEM(b []byte) string {
	if len(b) == 0 {
		return ""
	}
	// A code page never yields more UTF-16 units than it has bytes.
	wide := make([]uint16, len(b))
	n, err := windows.MultiByteToWideChar(oemCodePage, 0, &b[0], int32(len(b)), &wide[0], int32(len(wide)))
	if err != nil {
		return ""
	}
	return windows.UTF16ToString(wide[:n])
}

func regQuery(ctx context.Context, key string, value ...string) string {
	root := os.Getenv("SystemRoot")
	if root == "" {
		return ""
	}
	cmd := exec.Command(filepath.Join(root, "System32", "reg.exe"), append([]string{"query", key}, value...)...)
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NO_WINDOW}
	out, ok := outputWithin(ctx, lookupTimeout, cmd)
	if !ok {
		return ""
	}
	found, expand := regValue(decodeOEM(out))
	if expand {
		return expandVars(found, os.LookupEnv)
	}
	return found
}

func exePath(ctx context.Context, exe string) string {
	for _, hive := range []string{"HKCU", "HKLM"} {
		path := strings.Trim(regQuery(ctx, hive+`\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\`+exe, "/ve"), `"`)
		if path == "" {
			continue
		}
		if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() {
			return path
		}
	}
	return ""
}

func scanBrowsers(ctx context.Context) (found []string, defaultID string) {
	for _, e := range windowsExes {
		if exePath(ctx, e.key) != "" {
			found = append(found, e.id)
		}
	}
	progID := regQuery(ctx, `HKCU\SOFTWARE\Microsoft\Windows\Shell\Associations\UrlAssociations\http\UserChoice`, "/v", "ProgId")
	return found, browserOfProgID(progID)
}

func openBrowser(ctx context.Context, id, name, url string) error {
	for _, e := range windowsExes {
		if e.id != id {
			continue
		}
		path := exePath(ctx, e.key)
		if path == "" {
			return notInstalled(name)
		}
		cmd := exec.Command(path, url)
		if cmd.Start() != nil {
			return notStarted(name)
		}
		go func() { _ = cmd.Wait() }()
		return nil
	}
	return notInstalled(name)
}
