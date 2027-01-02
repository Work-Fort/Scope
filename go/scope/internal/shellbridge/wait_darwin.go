// SPDX-License-Identifier: Apache-2.0

package shellbridge

import (
	"time"

	"golang.org/x/sys/unix"
)

// waitExit waits for the end of a child without reaping it: its ID stays taken. macOS has
// no waitid that can be relied on.
func waitExit(pid int) {
	queue, err := unix.Kqueue()
	for err != nil { // no file descriptors left
		time.Sleep(100 * time.Millisecond)
		queue, err = unix.Kqueue()
	}
	defer unix.Close(queue)
	var event unix.Kevent_t
	unix.SetKevent(&event, pid, unix.EVFILT_PROC, unix.EV_ADD|unix.EV_ONESHOT)
	event.Fflags = unix.NOTE_EXIT
	got := make([]unix.Kevent_t, 1)
	// A child that has ended already is ESRCH, in the event or as the error.
	for {
		if _, err := unix.Kevent(queue, []unix.Kevent_t{event}, got, nil); err != unix.EINTR {
			return
		}
	}
}
