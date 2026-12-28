// SPDX-License-Identifier: Apache-2.0

package toast

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"unicode/utf16"

	"golang.org/x/sys/windows"
)

// appID is the AppUserModelID of the installer's Start menu entry. Windows shows
// no toasts of an application that it doesn't know.
const appID = "com.workfort.app"

// script never holds the texts: it takes them from the environment and puts them
// in the toast as text nodes, not as XML.
const script = `$ErrorActionPreference = 'Stop'
$null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
$null = [Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime]
$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
$text = $xml.GetElementsByTagName('text')
$null = $text.Item(0).AppendChild($xml.CreateTextNode([string]$env:WORKFORT_TOAST_TITLE))
$null = $text.Item(1).AppendChild($xml.CreateTextNode([string]$env:WORKFORT_TOAST_BODY))
if ($env:WORKFORT_TOAST_SILENT -eq '1') {
  $audio = $xml.CreateElement('audio')
  $audio.SetAttribute('silent', 'true')
  $null = $xml.DocumentElement.AppendChild($audio)
}
$toast = New-Object Windows.UI.Notifications.ToastNotification $xml
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($env:WORKFORT_TOAST_APP).Show($toast)
`

func command(ctx context.Context, m message) *exec.Cmd {
	system, err := windows.GetSystemDirectory()
	if err != nil {
		system = `C:\Windows\System32`
	}
	// Windows PowerShell: newer ones can't use these classes.
	cmd := exec.CommandContext(ctx, filepath.Join(system, `WindowsPowerShell\v1.0\powershell.exe`),
		"-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded(script))
	silent := "0"
	if m.silent {
		silent = "1"
	}
	cmd.Env = append(os.Environ(), "WORKFORT_TOAST_APP="+appID, "WORKFORT_TOAST_TITLE="+m.title,
		"WORKFORT_TOAST_BODY="+m.body, "WORKFORT_TOAST_SILENT="+silent)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW}
	return cmd
}

// encoded is the script in the form that no command line changes.
func encoded(script string) string {
	var b []byte
	for _, u := range utf16.Encode([]rune(script)) {
		b = binary.LittleEndian.AppendUint16(b, u)
	}
	return base64.StdEncoding.EncodeToString(b)
}
