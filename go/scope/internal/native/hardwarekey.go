// SPDX-License-Identifier: Apache-2.0

package native

import (
	"strings"
	"sync"
)

// hardwareKeys answers HardwareKeyActivity as the Rust app does today: no service
// hands out hardware-key requests yet (docs/hardware-key.md), so every one is
// refused and no key is ever asked. The page may learn only the word of Status.
type hardwareKeys struct {
	mu    sync.Mutex
	asked map[string]bool
}

const (
	notARequest  = "The request was refused: not a request ID."
	notConnected = "The service didn't answer: this fort has no hardware-key requests yet."
	notShown     = "The request is out of date: it isn't shown any more."
)

// refusal is what Kotlin reads instead of a review or a result.
type refusal struct {
	Error string `json:"error"`
	Code  string `json:"code"`
}

func isRequestID(id string) bool {
	return len(id) >= 1 && len(id) <= 64 && !strings.ContainsFunc(id, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_' || r == '-')
	})
}

func (k *hardwareKeys) status(id string) string {
	if !isRequestID(id) {
		return "rejected"
	}
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.asked[id] {
		return "service"
	}
	return "none"
}

func (k *hardwareKeys) prepare(id string) refusal {
	if !isRequestID(id) {
		return refusal{notARequest, "rejected"}
	}
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.asked == nil || len(k.asked) >= 256 { // the page chooses the IDs
		k.asked = map[string]bool{}
	}
	k.asked[id] = true
	return refusal{notConnected, "service"}
}

// HardwareKeyStatus, HardwareKeyReview and HardwareKeyRun are HardwareKeyNative's.
func (a *Android) HardwareKeyStatus(id string) string { return a.keys.status(id) }
func (a *Android) HardwareKeyReview(id string) any    { return a.keys.prepare(id) }

// HardwareKeyRun has nothing to run: no review was ever given out.
func (a *Android) HardwareKeyRun() any { return refusal{notShown, "stale"} }
