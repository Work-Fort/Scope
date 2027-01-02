// SPDX-License-Identifier: Apache-2.0

//go:build linux

package deviced

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sys/unix"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/sentinelv1"
)

const stateDir = "/var/lib/workfort-device"

// wallClock has no monotonic reading: that one stands still while a laptop sleeps.
func wallClock() time.Time { return time.Now().Round(0) }

// fixedEnv is the environment of everything that the service starts.
var fixedEnv = []string{"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin", "LC_ALL=C.UTF-8", "HOME=/root"}

// run waits for a program from the fixed list, and reads what it says, its errors too. A
// program that ends with an error code is no err.
type run func(ctx context.Context, argv ...string) (out []byte, code int, err error)

func runProgram(ctx context.Context, argv ...string) ([]byte, int, error) {
	c := exec.CommandContext(ctx, argv[0], argv[1:]...)
	c.Env = fixedEnv
	c.WaitDelay = 5 * time.Second
	out, err := c.CombinedOutput()
	var exit *exec.ExitError
	if errors.As(err, &exit) && exit.Exited() {
		return out, exit.ExitCode(), nil
	}
	return out, 0, err
}

func systemctl(ctx context.Context, action string) error {
	out, code, err := runProgram(ctx, "systemctl", "--quiet", action, Unit)
	if err == nil && code != 0 {
		err = fmt.Errorf("systemctl %s: exit code %d %s", action, code, bytes.TrimSpace(out))
	}
	return err
}

// machine is what the service knows of the computer. root is "/", but in tests.
type machine struct {
	root     string
	run      run
	sessions func(context.Context) ([]session, error)
	uname    func() (release, arch string)
	disk     func() *sentinelv1.DiskUsage
	// client is what the desktop app said, until it is another one.
	client struct {
		path    string
		changed time.Time
		info    *sentinelv1.ScopeClientInfo
	}
}

func thisMachine() *machine {
	return &machine{root: "/", run: runProgram, sessions: loginSessions, uname: uname, disk: rootDisk}
}

func (m *machine) path(p string) string { return filepath.Join(m.root, p) }

func (m *machine) read(p string) string {
	b, _ := os.ReadFile(m.path(p))
	return strings.TrimSpace(string(b))
}

func (m *machine) exists(p string) bool { _, err := os.Stat(m.path(p)); return err == nil }

// bootID is another one after every start.
func (m *machine) bootID() string { return m.read("/proc/sys/kernel/random/boot_id") }

func (m *machine) bootTime() time.Time {
	for line := range strings.Lines(m.read("/proc/stat")) {
		if at, ok := strings.CutPrefix(line, "btime "); ok {
			if n, err := strconv.ParseInt(strings.TrimSpace(at), 10, 64); err == nil {
				return time.Unix(n, 0)
			}
		}
	}
	return time.Time{}
}

func uname() (release, arch string) {
	var u unix.Utsname
	if unix.Uname(&u) != nil {
		return "", ""
	}
	return unix.ByteSliceToString(u.Release[:]), unix.ByteSliceToString(u.Machine[:])
}

func rootDisk() *sentinelv1.DiskUsage {
	var s unix.Statfs_t
	if unix.Statfs("/", &s) != nil || s.Blocks == 0 {
		return nil
	}
	size := int64(s.Bsize)
	return &sentinelv1.DiskUsage{TotalBytes: int64(s.Blocks) * size, UsedBytes: int64(s.Blocks-s.Bfree) * size, FreeBytes: int64(s.Bavail) * size}
}

// osRelease reads os-release(5).
func (m *machine) osRelease() map[string]string {
	out := map[string]string{}
	text := m.read("/etc/os-release")
	if text == "" {
		text = m.read("/usr/lib/os-release")
	}
	s := bufio.NewScanner(strings.NewReader(text))
	for s.Scan() {
		key, value, ok := strings.Cut(strings.TrimSpace(s.Text()), "=")
		if !ok || strings.HasPrefix(key, "#") {
			continue
		}
		if len(value) > 1 && (value[0] == '"' || value[0] == '\'') && value[len(value)-1] == value[0] {
			value = value[1 : len(value)-1]
			value = strings.NewReplacer(`\"`, `"`, `\$`, `$`, "\\`", "`", `\\`, `\`).Replace(value)
		}
		out[key] = value
	}
	return out
}

func (m *machine) family(release map[string]string) sentinelv1.OsFamily {
	switch release["ID"] {
	case "":
		return sentinelv1.OsUnspecified
	case "fedora":
		return sentinelv1.OsFedora
	case "omarchy":
		return sentinelv1.OsOmarchy
	case "arch":
		// Omarchy puts itself on top of Arch, in the home of the user.
		if homes, _ := filepath.Glob(m.path("/home/*/.local/share/omarchy/version")); len(homes) > 0 || m.exists("/usr/share/omarchy") {
			return sentinelv1.OsOmarchy
		}
		return sentinelv1.OsArch
	case "debian":
		return sentinelv1.OsDebian
	case "ubuntu":
		return sentinelv1.OsUbuntu
	}
	return sentinelv1.OsOther
}

// formFactor goes by the kind of chassis (SMBIOS), which a virtual machine hasn't.
func (m *machine) formFactor() sentinelv1.ReportedFormFactor {
	switch m.read("/sys/class/dmi/id/chassis_type") {
	case "8", "9", "10", "14", "30", "31", "32":
		return sentinelv1.FormFactorLaptop
	case "3", "4", "5", "6", "7", "13", "15", "16", "35", "36":
		return sentinelv1.FormFactorDesktop
	case "17", "23", "25", "28", "29":
		return sentinelv1.FormFactorServer
	}
	return sentinelv1.FormFactorUnknown
}

// facts are what the computer says about itself. What it can't find out is left out.
func (m *machine) facts(ctx context.Context, now time.Time) (*sentinelv1.DeviceFacts, error) {
	release := m.osRelease()
	host, _ := os.Hostname()
	f := &sentinelv1.DeviceFacts{Hostname: host, OsFamily: m.family(release), OsPrettyName: release["PRETTY_NAME"], OsVersion: release["VERSION_ID"],
		ReportedFormFactor: m.formFactor(), BootTime: sentinelv1.At(m.bootTime()), BootId: m.bootID(), DiskUsage: m.disk()}
	f.KernelVersion, f.Arch = m.uname()
	if f.DiskUsage != nil {
		f.DiskUsageMeasuredAt = sentinelv1.At(now)
	}
	sessions, err := m.sessions(ctx)
	for _, s := range sessions {
		if s.here() && !slices.Contains(f.LocalActiveSessions, s.user) {
			f.LocalActiveSessions = append(f.LocalActiveSessions, s.user)
		}
	}
	slices.Sort(f.LocalActiveSessions)
	return f, err
}

// posture is what the computer says about its hardware. It proves nothing, and what isn't
// certain is left open.
func (m *machine) posture(family sentinelv1.OsFamily) *sentinelv1.HardwarePosture {
	p := &sentinelv1.HardwarePosture{OsFamily: family}
	if !m.exists("/sys/firmware/efi") {
		if m.exists("/sys/firmware") {
			p.SecureBootState = sentinelv1.SecureBootUnsupported
		}
	} else if b, err := os.ReadFile(m.path("/sys/firmware/efi/efivars/SecureBoot-8be4df61-93ca-11d2-aa0d-00e098032b8c")); err == nil && len(b) == 5 {
		// Four bytes of attributes, and the value.
		p.SecureBootState = sentinelv1.SecureBootDisabled
		if b[4] == 1 {
			p.SecureBootState = sentinelv1.SecureBootEnabled
		}
	}
	// No TPM here doesn't say whether the firmware hides one.
	if m.read("/sys/class/tpm/tpm0/tpm_version_major") == "2" {
		p.Tpm2State = sentinelv1.Tpm2Available
	}
	p.DiskEncryptionState = m.encryption()
	return p
}

// encryption follows the device of the root filesystem down to the disks.
func (m *machine) encryption() sentinelv1.DiskEncryptionState {
	var source string
	for line := range strings.Lines(m.read("/proc/self/mountinfo")) {
		f := strings.Fields(line)
		if at := slices.Index(f, "-"); len(f) > 5 && f[4] == "/" && at > 0 && len(f) > at+2 {
			source = f[at+2] // the last one is on top
		}
	}
	if !strings.HasPrefix(source, "/dev/") {
		return sentinelv1.DiskUnspecified // ZFS, an overlay or the network
	}
	device, err := filepath.EvalSymlinks(m.path(source))
	if err != nil {
		return sentinelv1.DiskUnspecified
	}
	return m.encrypted(filepath.Base(device), 0)
}

func (m *machine) encrypted(name string, depth int) sentinelv1.DiskEncryptionState {
	dir := "/sys/class/block/" + name
	if depth > 8 || !m.exists(dir) {
		return sentinelv1.DiskUnspecified
	}
	if strings.HasPrefix(m.read(dir+"/dm/uuid"), "CRYPT-") {
		return sentinelv1.DiskEncrypted
	}
	below, err := os.ReadDir(m.path(dir + "/slaves"))
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return sentinelv1.DiskUnspecified
	}
	if len(below) == 0 {
		return sentinelv1.DiskNotEncrypted
	}
	worst := sentinelv1.DiskEncrypted
	for _, b := range below {
		switch m.encrypted(b.Name(), depth+1) {
		case sentinelv1.DiskNotEncrypted:
			return sentinelv1.DiskNotEncrypted
		case sentinelv1.DiskUnspecified:
			worst = sentinelv1.DiskUnspecified
		}
	}
	return worst
}
