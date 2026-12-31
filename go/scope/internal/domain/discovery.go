// SPDX-License-Identifier: Apache-2.0

package domain

// TokenDefaults are what an app needs to check a fort's tokens, as its Pylon is set
// up. Empty: Pylon doesn't know it, or is too old to tell.
type TokenDefaults struct {
	Audience string
	JWKSURL  string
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
