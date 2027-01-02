// SPDX-License-Identifier: Apache-2.0

//go:build linux

package deviced

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/sentinelv1"
)

// packages is the package manager of the system.
type packages interface {
	kind() sentinelv1.PackageManager
	// partial: single packages can be updated.
	partial() bool
	// update is the command for an update, or an error if the system can't do it.
	update(a *sentinelv1.NormalizedAction) ([]string, error)
	// done looks whether nothing of an update is left to install. An error means that
	// nobody can tell.
	done(ctx context.Context, a *sentinelv1.NormalizedAction) (bool, error)
	// stale: something old still runs, which only a restart changes. When in doubt it is.
	stale(ctx context.Context) bool
	// check looks for updates, without installing any.
	check(ctx context.Context) (all int, security *int, err error)
	// pending and versions are the commands of diagnostics.
	pending() []string
	versions(names []string) []string
}

// packagesOf is nil for a system that the service can't update.
func packagesOf(m *machine, dir string) packages {
	switch m.family(m.osRelease()) {
	case sentinelv1.OsFedora:
		return dnf{m.run}
	case sentinelv1.OsArch, sentinelv1.OsOmarchy:
		return pacman{m, filepath.Join(dir, "pacman")}
	}
	return nil
}

var errUnsupported = errors.New("this computer can't do that")

// A name can't be an option, a path, a pattern or a group.
var (
	packageName  = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9._+-]{0,199}$`)
	advisoryName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$`)
)

func all(names []string, allowed *regexp.Regexp) bool {
	for _, n := range names {
		if !allowed.MatchString(n) {
			return false
		}
	}
	return true
}

type dnf struct{ run run }

func (dnf) kind() sentinelv1.PackageManager { return sentinelv1.ManagerDnf }
func (dnf) partial() bool                   { return true }

// chosen are the arguments for what a targeted update is about.
func (dnf) chosen(t *sentinelv1.TargetedPackageUpdate) ([]string, error) {
	if !all(t.PackageNames, packageName) || !all(t.AdvisoryIds, advisoryName) ||
		len(t.PackageNames)+len(t.AdvisoryIds) == 0 && !t.SecurityOnly {
		return nil, errUnsupported
	}
	var args, cves, others []string
	if t.SecurityOnly {
		args = append(args, "--security")
	}
	for _, id := range t.AdvisoryIds {
		if strings.HasPrefix(strings.ToUpper(id), "CVE-") {
			cves = append(cves, id)
		} else {
			others = append(others, id)
		}
	}
	if len(cves) > 0 {
		args = append(args, "--cves="+strings.Join(cves, ","))
	}
	if len(others) > 0 {
		args = append(args, "--advisories="+strings.Join(others, ","))
	}
	return append(args, t.PackageNames...), nil
}

func (d dnf) update(a *sentinelv1.NormalizedAction) ([]string, error) {
	command := []string{"dnf", "--assumeyes", "upgrade", "--refresh"}
	if a.GetFullUpgrade() != nil {
		return command, nil
	}
	if t := a.GetTargetedUpdate(); t != nil {
		args, err := d.chosen(t)
		return append(command, args...), err
	}
	return nil, errUnsupported
}

// left asks for what an update would still install, from what dnf knows already: a newer
// version that came out meanwhile is another update.
func (d dnf) left(ctx context.Context, args ...string) (bool, error) {
	out, code, err := d.run(ctx, append([]string{"dnf", "--cacheonly", "--quiet", "check-upgrade"}, args...)...)
	switch {
	case err != nil:
		return false, err
	case code == 0 && bytes.Contains(out, []byte("No advisory found")):
		return true, nil // it is known to nobody here, so nothing shows that it was fixed
	case code == 0:
		return false, nil
	case code == 100:
		return true, nil
	}
	return false, fmt.Errorf("dnf check-upgrade: exit code %d", code)
}

func (d dnf) done(ctx context.Context, a *sentinelv1.NormalizedAction) (bool, error) {
	var args []string
	if t := a.GetTargetedUpdate(); t != nil {
		var err error
		if args, err = d.chosen(t); err != nil {
			return false, err
		}
		if len(t.PackageNames) > 0 {
			// One that isn't there has no update either.
			if _, code, err := d.run(ctx, append([]string{"rpm", "--query"}, t.PackageNames...)...); err != nil || code != 0 {
				return false, err
			}
		}
	}
	left, err := d.left(ctx, args...)
	return err == nil && !left, err
}

func (d dnf) stale(ctx context.Context) bool {
	_, code, err := d.run(ctx, "dnf", "--cacheonly", "needs-restarting", "--reboothint")
	return err != nil || code != 0
}

func (d dnf) check(ctx context.Context) (int, *int, error) {
	count := func(args ...string) (int, error) {
		out, code, err := d.run(ctx, append([]string{"dnf", "--quiet"}, args...)...)
		if err != nil {
			return 0, err
		}
		if code != 0 && code != 100 {
			return 0, fmt.Errorf("dnf check-upgrade: exit code %d", code)
		}
		if code == 0 {
			return 0, nil
		}
		seen := map[string]bool{}
		for line := range strings.Lines(string(out)) {
			if strings.HasPrefix(line, "Obsoleting") {
				break // what comes now replaces something
			}
			if f := strings.Fields(line); len(f) == 3 && strings.Contains(f[0], ".") {
				seen[f[0]] = true
			}
		}
		return len(seen), nil
	}
	n, err := count("--refresh", "check-upgrade")
	if err != nil {
		return 0, nil, err
	}
	s, err := count("--cacheonly", "check-upgrade", "--security")
	if err != nil {
		return n, nil, nil
	}
	return n, &s, nil
}

func (dnf) pending() []string { return []string{"dnf", "--quiet", "check-upgrade"} }
func (dnf) versions(names []string) []string {
	return append([]string{"rpm", "--query"}, names...)
}

// pacman only ever updates the whole system: one package by itself may not fit the rest.
type pacman struct {
	m *machine
	// own is a folder, which isn't secret, for a second list of what there is. Refreshing the system's own
	// without updating would make the next installation a partial update.
	own string
}

func (pacman) kind() sentinelv1.PackageManager { return sentinelv1.ManagerPacman }
func (pacman) partial() bool                   { return false }

func (pacman) update(a *sentinelv1.NormalizedAction) ([]string, error) {
	if a.GetFullUpgrade() == nil {
		return nil, errUnsupported
	}
	return []string{"pacman", "--sync", "--refresh", "--sysupgrade", "--noconfirm"}, nil
}

func (p pacman) left(ctx context.Context, args ...string) (int, error) {
	out, code, err := p.m.run(ctx, append([]string{"pacman", "--query", "--upgrades"}, args...)...)
	if err != nil {
		return 0, err
	}
	n := 0
	for line := range strings.Lines(string(out)) {
		switch f := strings.Fields(line); {
		case len(f) >= 4 && f[2] == "->":
			if f[len(f)-1] != "[ignored]" {
				n++
			}
		case strings.HasPrefix(line, "error:"):
			return 0, errors.New("pacman can't tell what is left to update")
		}
	}
	if code > 1 {
		return 0, fmt.Errorf("pacman --query --upgrades: exit code %d", code)
	}
	return n, nil
}

func (p pacman) done(ctx context.Context, _ *sentinelv1.NormalizedAction) (bool, error) {
	n, err := p.left(ctx)
	return err == nil && n == 0, err
}

// core is what runs from the start of the computer on.
var core = []string{"glibc", "systemd", "dbus", "openssl", "linux-firmware", "amd-ucode", "intel-ucode"}

func (p pacman) stale(ctx context.Context) bool {
	release, _ := p.m.uname()
	if release == "" || !p.m.exists("/usr/lib/modules/"+release+"/vmlinuz") && !p.m.exists("/usr/lib/modules/"+release+"/modules.dep") {
		return true // the kernel that runs was replaced
	}
	booted := p.m.bootTime()
	if booted.IsZero() {
		return true
	}
	out, _, err := p.m.run(ctx, append([]string{"pacman", "--query"}, core...)...)
	if err != nil {
		return true
	}
	for line := range strings.Lines(string(out)) {
		f := strings.Fields(line)
		if len(f) != 2 {
			continue // "error: package ... was not found"
		}
		at, ok := installDate(p.m.read(filepath.Join("/var/lib/pacman/local", f[0]+"-"+f[1], "desc")))
		if !ok || at.After(booted) {
			return true
		}
	}
	return false
}

func installDate(desc string) (time.Time, bool) {
	_, rest, ok := strings.Cut(desc, "%INSTALLDATE%\n")
	if !ok {
		return time.Time{}, false
	}
	line, _, _ := strings.Cut(rest, "\n")
	n, err := strconv.ParseInt(strings.TrimSpace(line), 10, 64)
	return time.Unix(n, 0), err == nil
}

func (p pacman) check(ctx context.Context) (int, *int, error) {
	if err := os.MkdirAll(p.own, 0o755); err != nil {
		return 0, nil, err
	}
	local := filepath.Join(p.own, "local")
	if _, err := os.Lstat(local); err != nil {
		if err := os.Symlink(p.m.path("/var/lib/pacman/local"), local); err != nil {
			return 0, nil, err
		}
	}
	if _, code, err := p.m.run(ctx, "pacman", "--sync", "--refresh", "--dbpath", p.own, "--logfile", "/dev/null"); err != nil || code != 0 {
		return 0, nil, errors.Join(errors.New("pacman can't get the list of packages"), err)
	}
	// Arch doesn't say which are for security.
	n, err := p.left(ctx, "--dbpath", p.own)
	return n, nil, err
}

func (p pacman) pending() []string {
	return []string{"pacman", "--query", "--upgrades", "--dbpath", p.own}
}
func (pacman) versions(names []string) []string {
	return append([]string{"pacman", "--query"}, names...)
}
