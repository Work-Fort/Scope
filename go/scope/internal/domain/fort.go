// SPDX-License-Identifier: Apache-2.0

// Package domain holds Scope's own types, the storage port and what the
// other ports pass. Their JSON is
// what web/shell reads.
package domain

import (
	"net/url"
	"strings"
)

// SharkfinService is the service that has a session token of its own, and whose
// replay cursor lives in the OIDC session row for the zero Owner.
const SharkfinService = "sharkfin"

// Fort is one configured fort.
type Fort struct {
	Name  string `json:"name"`
	Local bool   `json:"local"`
	// Embedded: the fort's stack runs inside Scope itself, so the shell shows the
	// shared UI that is compiled into it. Any other fort is a connected one, whose
	// Pylon delivers that UI: also one in containers on this computer. It is only
	// ever set outright, never worked out from Local, Pylon or an address.
	Embedded bool            `json:"embedded,omitempty"`
	Pylon    *string         `json:"pylon,omitempty"`
	Services []ServiceConfig `json:"services"`
}

// AppFort is what the desktop and mobile apps keep of a fort besides its sign-in.
type AppFort struct {
	Name   string // the key in addresses and in the store; it never changes
	Label  string // what the user calls it, or ""
	Pylon  string // the address it was added with, or ""
	Active bool   // the one that the app shows
}

// PylonURL is the fort's Pylon address without a trailing slash, or "".
func (f Fort) PylonURL() string {
	if f.Pylon == nil {
		return ""
	}
	return strings.TrimRight(strings.TrimSpace(*f.Pylon), "/")
}

// PlainHTTP: the fort itself is on plain http. The user agreed to that when they signed
// in, so its files may come over plain http too. Never for a fort on https.
func (f Fort) PlainHTTP() bool {
	address := f.PylonURL()
	if address == "" && len(f.Services) > 0 { // stored before forts had a Pylon
		address = strings.TrimSpace(f.Services[0].URL)
	}
	u, err := url.Parse(address)
	return err == nil && u.Scheme == "http" && u.Host != ""
}

// ServiceConfig is a service address probed directly.
type ServiceConfig struct {
	URL string `json:"url"`
}

// TrackedService is a service found at runtime, by Pylon or by a probe.
type TrackedService struct {
	Name                string            `json:"name"`
	Label               string            `json:"label"`
	Route               string            `json:"route"`
	BaseURL             string            `json:"base_url"`
	UI                  bool              `json:"ui"`
	Connected           bool              `json:"connected"`
	SetupMode           bool              `json:"setup_mode"`
	AdminOnly           bool              `json:"admin_only"`
	Display             string            `json:"display"`
	WSPaths             []string          `json:"ws_paths"`
	NotificationPath    *string           `json:"notification_path,omitempty"`
	Version             *string           `json:"version,omitempty"`
	UIHash              *string           `json:"ui_hash,omitempty"`
	CommandsPath        *string           `json:"commands_path,omitempty"`
	NotificationSounds  map[string]string `json:"notification_sounds,omitempty"`
	Capabilities        []string          `json:"capabilities,omitempty"`
	CapabilityBasePaths map[string]string `json:"capability_base_paths,omitempty"`
	// EntityPrefixes are the entity ID prefixes the service resolves ("wi_");
	// never set for a hosted service.
	EntityPrefixes []string `json:"entity_prefixes,omitempty"`
	// Icon is a symbolic key, never markup or a URL.
	Icon string `json:"icon,omitempty"`
	// ProjectID is the Hive project of a hosted service; nil for a fort-wide one.
	// Pylon lists a hosted service only for callers who can access its project,
	// so a list with one belongs to that caller.
	ProjectID *string `json:"project_id,omitempty"`
	RouteID   *string `json:"route_id,omitempty"`
	// FromPylon: Pylon's own listing named this service, not a probe. Only the
	// code that decodes Pylon's answer sets it.
	FromPylon bool `json:"from_pylon"`
}

// Hosted is true for a service hosted by a project. Scope never proxies to one.
func (s TrackedService) Hosted() bool { return s.ProjectID != nil }

// MayGetUserToken: only the fort-wide services Pylon lists get the user's token.
func (s TrackedService) MayGetUserToken() bool { return s.FromPylon && !s.Hosted() }

// IsAdminRole reports whether role may see admin_only services.
func IsAdminRole(role string) bool {
	r := strings.ToLower(strings.TrimSpace(role))
	return r == "admin" || r == "super_admin"
}

// FilterForRole leaves admin_only services out unless role is an admin's. The
// result is never nil, so it encodes as a JSON array.
func FilterForRole(services []TrackedService, role string) []TrackedService {
	out := make([]TrackedService, 0, len(services))
	for _, s := range services {
		if !s.AdminOnly || IsAdminRole(role) {
			out = append(out, s)
		}
	}
	return out
}
