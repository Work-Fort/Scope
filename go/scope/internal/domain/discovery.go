// SPDX-License-Identifier: Apache-2.0

package domain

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
