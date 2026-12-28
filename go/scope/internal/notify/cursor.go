// SPDX-License-Identifier: Apache-2.0

package notify

import (
	"slices"
	"time"
)

// holdSlack is time on top of the delay for the service to send what is due.
const holdSlack = 5 * time.Second

type heldCritical struct {
	id        int64
	releaseAt time.Time
	ping      uint64 // the first ping sent after releaseAt, counted from 1
}

// cursor is the replay cursor (?since=) of one connection.
//
// With a delay, a critical notification overtakes earlier ones the service
// still holds back. Moving the cursor to it at once would lose those if the
// connection drops, so it waits until a ping sent after the delay is answered:
// frames arrive in order. A later non-critical notification proves the same.
type cursor struct {
	last         int64 // 0: none
	hold         time.Duration
	held         []heldCritical
	pings, pongs uint64
}

func newCursor(since int64, delay time.Duration) *cursor {
	c := &cursor{last: since}
	if delay > 0 {
		c.hold = delay + holdSlack
	}
	return c
}

func (c *cursor) received(id int64, critical bool, now time.Time) {
	if critical && c.hold > 0 {
		c.held = append(c.held, heldCritical{id: id, releaseAt: now.Add(c.hold)})
		return
	}
	c.advance(id)
}

func (c *cursor) pingSent(now time.Time) {
	c.pings++
	for i := range c.held {
		if h := &c.held[i]; h.ping == 0 && !h.releaseAt.After(now) {
			h.ping = c.pings
		}
	}
}

func (c *cursor) pongReceived() {
	// One that answers no ping of ours proves nothing.
	c.pongs = min(c.pongs+1, c.pings)
	var released int64
	for _, h := range c.held {
		if h.ping != 0 && h.ping <= c.pongs {
			released = max(released, h.id)
		}
	}
	if released > 0 {
		c.advance(released)
	}
}

func (c *cursor) advance(id int64) {
	c.last = max(c.last, id)
	c.held = slices.DeleteFunc(c.held, func(h heldCritical) bool { return h.id <= c.last })
}
