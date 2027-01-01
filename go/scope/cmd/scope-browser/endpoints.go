// SPDX-License-Identifier: Apache-2.0

package main

import (
	"cmp"
	"errors"
	"fmt"
	"io/fs"
	"net/netip"
	"os"
	"strings"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/endpointsv1"
)

// Where Nexus lists the devices that are lent to this machine, also those lent
// after it started. The first variable that is set names the file.
const (
	devicesEnv         = "NEXUS_REMOTE_DEVICES_FILE"
	adjutantDevicesEnv = "ADJUTANT_REMOTE_DEVICES_FILE"
	devicesFile        = "/run/nexus/remote-devices/endpoints.json"
)

// lentBrowser is one browser that is lent to this machine.
type lentBrowser struct {
	LeaseID  string `json:"lease_id"`
	Endpoint string `json:"endpoint"`
}

// lentBrowsers reads the list anew, as Nexus replaces the file with every change.
// One bad browser makes the whole list bad: without it, the choice among the
// others could look clear when it isn't.
func lentBrowsers(env func(string) string, now time.Time) ([]lentBrowser, error) {
	path := cmp.Or(env(devicesEnv), env(adjutantDevicesEnv), devicesFile)
	b, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("the list of lent devices can't be read: %w", err)
	}
	browsers, err := activeBrowsers(b, now)
	if err != nil {
		return nil, fmt.Errorf("the list of lent devices in %s is not valid: %w", path, err)
	}
	return browsers, nil
}

func activeBrowsers(b []byte, now time.Time) ([]lentBrowser, error) {
	s, err := endpointsv1.Read(b)
	if err != nil {
		return nil, err
	}
	if s.GetRevision() == 0 {
		return nil, errors.New("it has no revision")
	}
	var active []lentBrowser
	seen := map[netip.AddrPort]bool{}
	for _, e := range s.GetEndpoints() {
		if e.GetKind() != "browser" {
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
			active = append(active, lentBrowser{e.GetLeaseId(), e.GetEndpoint()})
		}
	}
	return active, nil
}

// find sets the address to that of the only browser that is lent to this machine.
func (c *command) find(env func(string) string, out *output) int {
	out.Action, out.RequestID = c.name, c.request.RequestId
	browsers, err := lentBrowsers(env, time.Now())
	switch {
	case err != nil:
		out.Error = &failure{"NOT_CONNECTED", err.Error(), true}
		return exitLost
	case len(browsers) == 0:
		out.Error = &failure{"NOT_CONNECTED", "no browser is lent to this machine", true}
		return exitLost
	case len(browsers) > 1:
		var each []string
		for _, b := range browsers {
			each = append(each, b.LeaseID+" at "+b.Endpoint)
		}
		out.Browsers = browsers
		out.Error = &failure{"USAGE", "several browsers are lent to this machine; choose one with --endpoint: " + strings.Join(each, ", "), true}
		return exitUsage
	}
	c.endpoint = browsers[0].Endpoint
	return exitOK
}
