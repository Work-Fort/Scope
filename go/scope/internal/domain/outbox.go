// SPDX-License-Identifier: Apache-2.0

package domain

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
)

// The outbox keeps what a service's UI could not send yet, on this device, in the apps
// only. Every row is one user's on one fort; who that is comes from the stored sign-in,
// never from the page. Nothing is deleted to make room, nor when a session ends: only
// when the UI says an item was delivered, or the user agreed to lose it.

// Outbox is one service's rows of one user on one fort.
type Outbox struct {
	Fort, Owner, Service string
	// Epoch is the fort's when the page opened the outbox. It goes up when rows are wiped
	// or the user changes, and writes from before count no more.
	Epoch int64
}

// OutboxItem is opaque to Scope. It must not hold a token or another secret.
type OutboxItem struct {
	ID        string          `json:"id"`
	Payload   json.RawMessage `json:"payload"`
	CreatedAt Time            `json:"created_at"`
}

// Limits of the outbox. Those of a service are per fort.
const (
	OutboxItemBytes    = 64 << 10
	OutboxServiceItems = 500
	OutboxServiceBytes = 4 << 20
)

// DiscardAll is for a wipe that the user confirmed without a count.
const DiscardAll = math.MaxInt

var (
	ErrOutboxStale    = errors.New("the outbox was emptied or belongs to another account now")
	ErrOutboxFull     = errors.New("too many items are waiting")
	ErrOutboxTooLarge = errors.New("the item is too large")
	ErrOutboxConflict = errors.New("another item has this ID")
)

// OtherAccount holds up a sign-in: items of another account wait on the same fort, and
// the user has not agreed to delete them.
type OtherAccount struct{ Waiting int }

func (e *OtherAccount) Error() string {
	return fmt.Sprintf("%d unsent items of another account are waiting", e.Waiting)
}
