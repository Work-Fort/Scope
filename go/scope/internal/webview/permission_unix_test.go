// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin)

package webview

import (
	"path/filepath"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/webview/webviewtest"
)

// The handler of a real window denies whatever the machine has: the request is the
// test's own, not one that needs a camera or a location service to come up.
func TestPermissionsAreDenied(t *testing.T) {
	a := launch(t, filepath.Join(t.TempDir(), "scope.db"), nil)
	c := make(chan [2]int, 1)
	Do(func() {
		allowed, denied := webviewtest.AskPermission(a.window.handle())
		c <- [2]int{allowed, denied}
	})
	select {
	case got := <-c:
		if got[0] != 0 || got[1] == 0 {
			t.Errorf("allowed %d, denied %d", got[0], got[1])
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no answer")
	}
}
