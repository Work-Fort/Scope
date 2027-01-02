// SPDX-License-Identifier: Apache-2.0

//go:build desktop && ((linux && !android) || darwin || windows)

// Package screentest reads and uses the native windows of the hardware-key screens as a
// person does. For tests only.
package screentest

import "time"

// Window is one window by its title. Its methods must not be called on the main thread.
type Window string

// Wait waits until the window is there, or is gone.
func (w Window) Wait(open bool) bool {
	for range 250 {
		if w.Open() == open {
			return true
		}
		time.Sleep(20 * time.Millisecond)
	}
	return false
}

// Open says whether the window is visible.
func (w Window) Open() bool { return do(w, isOpen, "", 0) }

// Shows says whether one of its texts is exactly this one.
func (w Window) Shows(text string) bool { return do(w, shows, text, 0) }

// Working says whether it has a bar for work that goes on.
func (w Window) Working() bool { return do(w, isWorking, "", 0) }

// Enabled says whether the button can be used.
func (w Window) Enabled(button string) bool { return do(w, isEnabled, button, 0) }

// Click presses the button, even one that is disabled.
func (w Window) Click(button string) bool { return do(w, click, button, 0) }

// Type replaces the text of the PIN field.
func (w Window) Type(pin string) bool { return do(w, typePIN, pin, 0) }

// Choose takes another entry of the list of keys.
func (w Window) Choose(key int) bool { return do(w, choose, "", key) }

// Close closes the window as its title bar does.
func (w Window) Close() bool { return do(w, closeWindow, "", 0) }

// Save draws the window's content into a PNG file. Not on Windows.
func (w Window) Save(file string) bool { return do(w, save, file, 0) }

// The same numbers as in screentest.h.
const (
	isOpen = iota
	shows
	isEnabled
	click
	typePIN
	choose
	closeWindow
	save
	isWorking
)
