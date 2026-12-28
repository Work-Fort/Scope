// SPDX-License-Identifier: Apache-2.0

package downloads

// Taskbar is what the taskbar button (Windows), Dock icon (macOS) or launcher entry
// (Linux) shows. The zero value hides the bar.
type Taskbar struct {
	Visible bool
	// Indeterminate: a running download's size is unknown.
	Indeterminate bool
	Percent       int
}

// taskbarOf puts all running downloads together, by bytes.
func taskbarOf(downloads []Download) Taskbar {
	running, done, all := false, 0.0, 0.0
	for _, d := range downloads {
		if d.State != Running {
			continue
		}
		if d.Total == nil {
			return Taskbar{Visible: true, Indeterminate: true}
		}
		running = true
		done += float64(min(d.Downloaded, *d.Total))
		all += float64(*d.Total)
	}
	if !running || all == 0 { // only empty files
		return Taskbar{Visible: running}
	}
	return Taskbar{Visible: true, Percent: int(done * 100 / all)}
}
