// SPDX-License-Identifier: Apache-2.0

package domain

import (
	"encoding/json"
	"time"
)

// Urgency is how much attention a notification asks for.
type Urgency string

const (
	Passive Urgency = "passive"
	Active  Urgency = "active"
	// Critical stays unread until it is opened or dismissed by itself.
	Critical Urgency = "critical"
)

// UrgencyFromWire reads the contract's open string: unset is passive, and a
// value this version does not know is active, so a later tier still shows.
func UrgencyFromWire(v string) Urgency {
	switch v {
	case "", "passive":
		return Passive
	case "critical":
		return Critical
	}
	return Active
}

// Level is a user's notification preference for one service.
type Level string

const (
	Mute        Level = "mute"
	PassiveOnly Level = "passive_only"
	AllowUrgent Level = "allow_urgent"
)

// LevelFrom maps anything unknown to the default, AllowUrgent.
func LevelFrom(v string) Level {
	if l := Level(v); l == Mute || l == PassiveOnly {
		return l
	}
	return AllowUrgent
}

// Time is a UTC instant written as chrono (scope-core) writes it: 0, 3, 6 or 9
// fractional digits. The database compares these strings, so the form matters.
type Time struct{ time.Time }

func (t Time) format(zone string) string {
	u, layout := t.UTC(), "2006-01-02T15:04:05"
	switch ns := u.Nanosecond(); {
	case ns == 0:
	case ns%1_000_000 == 0:
		layout += ".000"
	case ns%1_000 == 0:
		layout += ".000000"
	default:
		layout += ".000000000"
	}
	return u.Format(layout) + zone
}

// DB is the form stored in SQLite.
func (t Time) DB() string { return t.format("+00:00") }

func (t Time) MarshalJSON() ([]byte, error) { return json.Marshal(t.format("Z")) }

func (t *Time) UnmarshalJSON(b []byte) error { return t.Time.UnmarshalJSON(b) }

// Notification is one entry of the bell.
type Notification struct {
	ID        *int64  `json:"id,omitempty"`
	Service   string  `json:"service"`
	Title     string  `json:"title"`
	Body      *string `json:"body,omitempty"`
	Urgency   Urgency `json:"urgency"`
	Route     *string `json:"route,omitempty"`
	Read      bool    `json:"read"`
	CreatedAt Time    `json:"created_at"`
	// The upstream message that triggered it.
	SourceID          *int64  `json:"source_id,omitempty"`
	SourceChannel     *string `json:"source_channel,omitempty"`
	SourceChannelUUID *string `json:"source_channel_uuid,omitempty"`
	// Sound is only carried on live deliveries, never stored.
	Sound *string `json:"sound,omitempty"`
}

// NotificationsRead lists the local IDs that flipped to read. It carries no
// unread total, which could arrive after a newer notification and wipe it.
type NotificationsRead struct {
	ReadIDs []int64 `json:"read_ids"`
}
