// SPDX-License-Identifier: Apache-2.0

package sudoapproval

import (
	"context"
	"sync"
	"time"
)

// The main window plays the sound of a new request, as for every other notification: it
// knows the user's sounds, the mute and the quiet hours. The toast waits for it, so that
// the notification server makes a sound only if WorkFort didn't take care of it.

// chimeTimeout: the window answers within 1.5 seconds, unless it is still loading or
// hangs. A request must show even then.
const chimeTimeout = 3 * time.Second

// chimes has the one chime that waits for its answer.
type chimes struct {
	mu     sync.Mutex
	last   uint64
	answer chan bool
}

// handled asks with ask, and returns whether the sound was taken care of: played, or left
// out because the user wants it quiet.
func (c *chimes) handled(ctx context.Context, timeout time.Duration, ask func(id uint64) bool) bool {
	answer := make(chan bool, 1)
	c.mu.Lock()
	c.last++
	id := c.last
	c.answer = answer
	c.mu.Unlock()
	if !ask(id) {
		return false
	}
	late := time.NewTimer(timeout)
	defer late.Stop()
	select {
	case handled := <-answer:
		return handled
	case <-late.C:
	case <-ctx.Done():
	}
	return false
}

// answered: an answer to an earlier chime is too late.
func (c *chimes) answered(id uint64, handled bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.last == id && c.answer != nil {
		c.answer <- handled
		c.answer = nil
	}
}
