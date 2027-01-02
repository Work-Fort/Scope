// SPDX-License-Identifier: Apache-2.0

package shellbridge

import (
	"errors"
	"os"
	"os/exec"
	"strings"
)

const (
	helperProgram    = "/usr/local/libexec/workfort/workfort-shell-helper"
	helperConfigFile = "/etc/workfort/shell-helper.json"
	// helperRunFolder is made by systemd, for the account.
	helperRunFolder = "/run/workfort-shell-helper"
	helperHome      = "/var/lib/workfort-shell"

	unitName = "workfort-shell-helper.service"
	unitFile = "/etc/systemd/system/" + unitName
	// Everything the helper started ends with it: KillMode is control-group by default.
	// NoNewPrivileges: neither sudo nor any other setuid program works in it.
	unit = `[Unit]
Description=WorkFort shell helper: runs agents' commands as ` + HelperUser + `

[Service]
ExecStart=` + helperProgram + ` shell-helper serve
User=` + HelperUser + `
RuntimeDirectory=workfort-shell-helper
RuntimeDirectoryMode=0755
WorkingDirectory=~
NoNewPrivileges=yes
Restart=on-failure
RestartSec=2

[Install]
WantedBy=multi-user.target
`
)

func createUser() error {
	shell := "/bin/false"
	for _, path := range []string{"/usr/sbin/nologin", "/sbin/nologin"} {
		if _, err := os.Stat(path); err == nil {
			shell = path
			break
		}
	}
	return command("useradd", "--system", "--user-group", "--create-home", "--home-dir", helperHome, "--shell", shell, HelperUser)
}

func startService(uint32) error {
	if _, err := exec.LookPath("systemctl"); err != nil {
		return errors.New("the shell helper needs systemd")
	}
	if err := replaceFile(unitFile, 0o644, strings.NewReader(unit)); err != nil {
		return err
	}
	if err := command("systemctl", "daemon-reload"); err != nil {
		return err
	}
	if err := command("systemctl", "enable", unitName); err != nil {
		return err
	}
	return command("systemctl", "restart", unitName)
}

func stopService() error {
	if _, err := os.Stat(unitFile); err != nil {
		return nil
	}
	return errors.Join(command("systemctl", "disable", "--now", unitName), os.Remove(unitFile), command("systemctl", "daemon-reload"))
}
