// SPDX-License-Identifier: Apache-2.0

//go:build linux || darwin || windows

package tauri

import (
	"errors"
	"fmt"
	"os"
	"slices"
	"testing"
	"time"
)

// TestOneAtATime plays both sides of the protocol under a name of its own. That they are
// also the Tauri app's sides was read from the plugin's source, and is on the checklist
// (docs/plans/go-ga-parity-checklist.md) to try with the real one.
func TestOneAtATime(t *testing.T) {
	if noBus(t) {
		t.Skip("no session bus")
	}
	id := fmt.Sprintf("com.workfort.test-%d", os.Getpid())
	got := make(chan []string, 1)
	release, err := claim(id, func(args []string) { got <- args })
	if err != nil {
		t.Fatal(err)
	}
	if _, err := claim(id, nil); !errors.Is(err, ErrRunning) {
		t.Fatal(err)
	}
	select {
	case args := <-got:
		if !slices.Equal(args, os.Args) {
			t.Errorf("%q, want %q", args, os.Args)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the arguments didn't arrive")
	}
	release()
	again, err := claim(id, func([]string) {})
	if err != nil {
		t.Fatal("after the first ended:", err)
	}
	again()
}
