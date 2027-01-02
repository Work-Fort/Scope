// SPDX-License-Identifier: Apache-2.0

package shellbridge

import (
	"errors"
	"fmt"
	"os"
	"os/user"
	"strconv"
	"strings"
)

const (
	helperLabel      = "com.workfort.shell-helper"
	helperProgram    = "/Library/PrivilegedHelperTools/" + helperLabel
	helperConfigFile = "/Library/Application Support/WorkFort/shell-helper.json"
	// helperRunFolder is the account's. launchd makes none, and /var/run is empty after a restart.
	helperRunFolder = "/Library/Application Support/WorkFort/shell-helper"
	helperHome      = "/var/workfort-shell"

	plistFile = "/Library/LaunchDaemons/" + helperLabel + ".plist"
	// launchd ends the whole process group of a job with it; the helper ends those of its jobs.
	plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>` + helperLabel + `</string>
  <key>ProgramArguments</key>
  <array><string>` + helperProgram + `</string><string>shell-helper</string><string>serve</string></array>
  <key>UserName</key><string>` + HelperUser + `</string>
  <key>GroupName</key><string>` + HelperUser + `</string>
  <key>InitGroups</key><true/>
  <key>EnvironmentVariables</key>
  <dict><key>HOME</key><string>` + helperHome + `</string><key>USER</key><string>` + HelperUser + `</string></dict>
  <key>WorkingDirectory</key><string>` + helperHome + `</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict>
</plist>
`
)

// freeID is an ID of the range for hidden accounts that neither an account nor a group has.
func freeID() (string, error) {
	for id := 499; id >= 300; id-- {
		text := strconv.Itoa(id)
		_, err := user.LookupId(text)
		_, groupErr := user.LookupGroupId(text)
		var noUser user.UnknownUserIdError
		var noGroup user.UnknownGroupIdError
		if errors.As(err, &noUser) && errors.As(groupErr, &noGroup) {
			return text, nil
		}
	}
	return "", errors.New("no ID is free for the account")
}

func createUser() error {
	id, err := freeID()
	if err != nil {
		return err
	}
	u, g := "/Users/"+HelperUser, "/Groups/"+HelperUser
	for _, args := range [][]string{
		{"-create", g}, {"-create", g, "PrimaryGroupID", id}, {"-create", g, "Password", "*"},
		{"-create", u}, {"-create", u, "UniqueID", id}, {"-create", u, "PrimaryGroupID", id},
		{"-create", u, "UserShell", "/usr/bin/false"}, {"-create", u, "NFSHomeDirectory", helperHome},
		{"-create", u, "RealName", "WorkFort agents"}, {"-create", u, "IsHidden", "1"}, {"-create", u, "Password", "*"},
	} {
		if err := command("/usr/bin/dscl", append([]string{"."}, args...)...); err != nil {
			return err
		}
	}
	return nil
}

func startService(uid uint32) error {
	u, err := user.LookupId(strconv.FormatUint(uint64(uid), 10))
	if err != nil {
		return err
	}
	gid, err := strconv.Atoi(u.Gid)
	if err != nil {
		return err
	}
	for path, mode := range map[string]os.FileMode{helperHome: 0o700, helperRunFolder: 0o755} {
		if err := errors.Join(os.MkdirAll(path, mode), os.Chown(path, int(uid), gid), os.Chmod(path, mode)); err != nil {
			return err
		}
	}
	if err := replaceFile(plistFile, 0o644, strings.NewReader(plist)); err != nil {
		return err
	}
	_ = command("/bin/launchctl", "bootout", "system/"+helperLabel) // of an earlier install
	if err := command("/bin/launchctl", "bootstrap", "system", plistFile); err != nil {
		return fmt.Errorf("the helper didn't start: %w", err)
	}
	return nil
}

func stopService() error {
	if _, err := os.Stat(plistFile); err != nil {
		return nil
	}
	return errors.Join(command("/bin/launchctl", "bootout", "system/"+helperLabel), os.Remove(plistFile))
}
