// SPDX-License-Identifier: Apache-2.0

package serialbridge

import "time"

// stalled is how long bytes may wait for the other side's flow control.
const stalled = 500 * time.Millisecond

// awaitSent asks for the number of bytes left until there are none, or until they
// stop moving.
func awaitSent(closing <-chan struct{}, baud int, left func() (int, error)) error {
	last, moved := -1, time.Now()
	// At a low rate one byte takes long by itself, and adapters take many at once.
	patience := stalled + 64*12*time.Second/time.Duration(baud)
	tick := time.NewTicker(2 * time.Millisecond)
	defer tick.Stop()
	for {
		n, err := left()
		if err != nil || n == 0 {
			return err
		}
		if n != last {
			last, moved = n, time.Now()
		} else if time.Since(moved) > patience {
			return nil
		}
		select {
		case <-closing:
			return ErrClosed
		case <-tick.C:
		}
	}
}
