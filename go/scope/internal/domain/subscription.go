// SPDX-License-Identifier: Apache-2.0

package domain

import (
	"errors"
	"time"
)

// ErrTokenRefused: the service answered 401, so it doesn't take the token.
var ErrTokenRefused = errors.New("token refused")

// NotificationEvent is one change to show. Exactly one field is set.
type NotificationEvent struct {
	Notification *Notification
	Read         *NotificationsRead
	Badge        *Badge
}

// Badge is a service's current open-action count. It is never stored.
type Badge struct {
	Service string `json:"service"`
	Count   uint64 `json:"count"`
}

// Subscription is how to read a service's notification stream; zero values are
// the defaults.
type Subscription struct {
	Token string
	Since int64 // replay what came after this upstream ID; 0: nothing
	// Ping is the keepalive interval (60 s), Pong the longest silence (150 s).
	Ping, Pong time.Duration
	// Delay asks the service to hold notifications back, in case they are read
	// elsewhere. Critical ones skip it.
	Delay time.Duration
	// Moved is told of a new replay cursor, after what it covers was stored and
	// before the event of it goes out.
	Moved func(cursor int64)
}
