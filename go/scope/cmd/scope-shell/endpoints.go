// SPDX-License-Identifier: Apache-2.0

package main

import (
	"cmp"
	"errors"
	"fmt"
	"io/fs"
	"net/netip"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/endpointsv1"
)

// Where Nexus lists the devices that are lent to this machine, also those lent
// after it started. The first variable that is set names the file.
const (
	devicesEnv         = "NEXUS_REMOTE_DEVICES_FILE"
	adjutantDevicesEnv = "ADJUTANT_REMOTE_DEVICES_FILE"
	// endpointEnv is from the start of this machine, and never changes.
	endpointEnv = "NEXUS_DEVICE_SHELL"
)

// devicesFile is used without either variable. Another one in tests.
var devicesFile = "/run/nexus/remote-devices/endpoints.json"

// lentShell is one shell that is lent to this machine.
type lentShell struct {
	LeaseID  string `json:"lease_id"`
	Endpoint string `json:"endpoint"`
}

// lentShells reads the list anew, as Nexus replaces the file with every change. listed is
// false only where there is no list at all. One bad shell makes the whole list bad: without
// it, the choice among the others could look clear when it isn't.
func lentShells(env func(string) string, now time.Time) (shells []lentShell, listed bool, err error) {
	named := cmp.Or(env(devicesEnv), env(adjutantDevicesEnv))
	path := cmp.Or(named, devicesFile)
	b, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, named != "", nil
	}
	if err != nil {
		return nil, true, fmt.Errorf("the list of lent devices can't be read: %w", err)
	}
	if shells, err = activeShells(b, now); err != nil {
		return nil, true, fmt.Errorf("the list of lent devices in %s is not valid: %w", path, err)
	}
	return shells, true, nil
}

func activeShells(b []byte, now time.Time) ([]lentShell, error) {
	s, err := endpointsv1.Read(b)
	if err != nil {
		return nil, err
	}
	if s.GetRevision() == 0 {
		return nil, errors.New("it has no revision")
	}
	var active []lentShell
	seen := map[netip.AddrPort]bool{}
	for _, e := range s.GetEndpoints() {
		if e.GetKind() != "shell" {
			continue
		}
		address, err := netip.ParseAddrPort(e.GetEndpoint())
		if err != nil {
			return nil, fmt.Errorf("the endpoint of lease %q is not <ip>:<port>", e.GetLeaseId())
		}
		// With neither, from an older Nexus, it is lent for as long as it is listed.
		if until := e.GetExpiresAt(); until != "" {
			if e.GetUntilRevoked() {
				return nil, fmt.Errorf("lease %q both expires and lasts until it is revoked", e.GetLeaseId())
			}
			expires, err := time.Parse(time.RFC3339, until)
			if err != nil {
				return nil, fmt.Errorf("the expiry of lease %q is not a time", e.GetLeaseId())
			}
			if !now.Before(expires) {
				continue
			}
		}
		if !seen[address] {
			seen[address] = true
			active = append(active, lentShell{e.GetLeaseId(), e.GetEndpoint()})
		}
	}
	return active, nil
}

// find is the address of the shell to use: the one of the user's --endpoint if that is lent
// now, else the only one that is. Only a machine without any list goes by endpointEnv or by
// --endpoint alone. Nothing in the environment stands in for a list that is empty or bad.
func find(chosen string, env func(string) string, out *output) (endpoint string, code int) {
	shells, listed, err := lentShells(env, time.Now())
	fail := func(code int, name, message string) (string, int) {
		out.Error = &failure{name, message, true}
		return "", code
	}
	switch {
	case err != nil:
		return fail(exitLost, "NOT_CONNECTED", err.Error())
	case !listed:
		if endpoint = cmp.Or(chosen, env(endpointEnv)); endpoint == "" {
			return fail(exitLost, "NOT_CONNECTED", "no shell is lent to this machine")
		}
		if _, err := netip.ParseAddrPort(endpoint); err != nil {
			return fail(exitUsage, "USAGE", "the endpoint must be <ip>:<port>")
		}
		return endpoint, exitOK
	case len(shells) == 0:
		return fail(exitLost, "NOT_CONNECTED", "no shell is lent to this machine")
	case chosen != "":
		want, _ := netip.ParseAddrPort(chosen) // parse has checked it
		i := slices.IndexFunc(shells, func(s lentShell) bool { a, err := netip.ParseAddrPort(s.Endpoint); return err == nil && a == want })
		if i < 0 {
			out.Shells = shells
			return fail(exitLost, "NOT_CONNECTED", "no shell at "+chosen+" is lent to this machine now")
		}
		return shells[i].Endpoint, exitOK
	case len(shells) > 1:
		var each []string
		for _, s := range shells {
			each = append(each, s.LeaseID+" at "+s.Endpoint)
		}
		out.Shells = shells
		return fail(exitUsage, "USAGE", "several shells are lent to this machine; choose one with --endpoint: "+strings.Join(each, ", "))
	}
	return shells[0].Endpoint, exitOK
}
