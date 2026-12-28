// SPDX-License-Identifier: Apache-2.0

// Package stack holds what the parts of Local WorkFort (the WorkFort services on
// the user's own Docker or Podman) share: the container engine, the pinned
// images, the settings and secrets on disk, the preflight check and the company
// network settings.
//
// The Rust desktop app uses the same directory, keychain items, containers and
// labels, so names and formats here must stay as they are there. Nothing runs at
// app start: engines and ports are only looked at when the user asks.
package stack

import (
	"fmt"
	"log/slog"
	"strconv"
	"strings"
)

// Services in start order.
var Services = []string{"pylon", "sharkfin", "hive", "flow", "combine"}

// SeedConsumers of `pylon local-init` seeds that have a service or the app. The
// keepers have seeds too, see Keepers.
var SeedConsumers = []string{"sharkfin", "hive", "flow", "combine", "scope"}

const (
	// LabelLocal is on every container, volume and network we create.
	LabelLocal   = "dev.workfort.local"
	LabelService = "dev.workfort.service"
	LabelSeed    = "dev.workfort.seed"
	// LabelGamePort is the game port that a Pylon container publishes.
	LabelGamePort = "dev.workfort.game-port"
	// LabelSpec is the SpecFingerprint of a service container, so a changed
	// setting (e.g. Flow's worker image) is seen as an update.
	LabelSpec = "dev.workfort.spec"
	// LabelVersion is the image tag a service container was created from.
	LabelVersion = "dev.workfort.version"
	// Network is the containers' own network.
	Network = "workfort-local"

	BootProgressEvent   = "local://boot-progress"
	UpdateProgressEvent = "local://update-progress"
)

// Labels are LabelLocal and the given name, value pairs.
func Labels(pairs ...string) map[string]string {
	m := map[string]string{LabelLocal: "1"}
	for i := 0; i+1 < len(pairs); i += 2 {
		m[pairs[i]] = pairs[i+1]
	}
	return m
}

// ParseOwner parses a numeric `<uid>:<gid>`.
func ParseOwner(s string) (uid, gid uint32, err error) {
	u, g, ok := strings.Cut(s, ":")
	if !ok {
		return 0, 0, fmt.Errorf("owner %s is not <uid>:<gid>", s)
	}
	un, err := strconv.ParseUint(u, 10, 32)
	if err != nil {
		return 0, 0, fmt.Errorf("owner %s: bad uid", s)
	}
	gn, err := strconv.ParseUint(g, 10, 32)
	if err != nil {
		return 0, 0, fmt.Errorf("owner %s: bad gid", s)
	}
	return uint32(un), uint32(gn), nil
}

// ClientSecretForIssuer is the OIDC client secret for a token endpoint of
// issuerURL, if that is the Local WorkFort's Pylon, else "". Other forts are
// public PKCE clients.
func ClientSecretForIssuer(p LocalPaths, issuerURL string) string {
	var fort LocalFortEntry
	if found, err := p.Read(p.Fort(), &fort); err != nil || !found {
		return ""
	}
	if strings.TrimRight(fort.IssuerURL, "/") != strings.TrimRight(strings.TrimSpace(issuerURL), "/") {
		return ""
	}
	secret, _, err := p.Secrets().Get(OIDCClientSecretKey(LocalFortID))
	if err != nil {
		slog.Warn("Local WorkFort client secret", "error", err)
		return ""
	}
	return secret
}
