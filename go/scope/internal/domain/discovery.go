// SPDX-License-Identifier: Apache-2.0

package domain

import "encoding/json"

// TokenDefaults are what an app needs to check a fort's tokens, as its Pylon is set
// up. Empty: Pylon doesn't know it, or is too old to tell.
type TokenDefaults struct {
	Audience string
	JWKSURL  string
}

// MaintenanceNotice is one workfort.pylon.v1.MaintenanceNotice as the JSON that the shell
// gets: only the fields of that message, all of them passive text.
type MaintenanceNotice = json.RawMessage

// CallerCatalog is what Pylon lists for one caller and no other.
type CallerCatalog struct {
	// Hosted are the hosted services that the caller may see.
	Hosted []TrackedService
	// Notices are the active maintenance notices that the caller didn't dismiss.
	Notices []MaintenanceNotice
}

// DiscoveryOutcome is what Pylon said to a request for its catalog.
type DiscoveryOutcome int

const (
	DiscoveryOK DiscoveryOutcome = iota
	// DiscoveryAuthRequired: sign in at the returned address first.
	DiscoveryAuthRequired
	// DiscoveryExpired: Pylon refused the token (401).
	DiscoveryExpired
	// DiscoveryFailed: no usable answer.
	DiscoveryFailed
)
