// SPDX-License-Identifier: Apache-2.0

package native

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
)

// TestStart: the providers are all there. What the host does with them is tested
// in package host.
func TestStart(t *testing.T) {
	ctx, dir := context.Background(), t.TempDir()
	o := Options{Web: fstest.MapFS{"index.html": {Data: []byte("shell")}}, Database: filepath.Join(dir, "scope.db")}
	for range 2 { // Close lets go of the database
		h, err := Start(ctx, o)
		if err != nil {
			t.Fatal(err)
		}
		if b := h.Bootstrap(); !strings.HasPrefix(b.Origin, "http://") || b.Boot == "" {
			t.Errorf("bootstrap: %v", b)
		}
		if err := h.Complete(ctx, "default", "workfort://auth/callback?code=x&state=y"); err == nil {
			t.Error("a callback without a sign-in was accepted")
		}
		if err := h.Close(); err != nil {
			t.Error(err)
		}
	}
	o.Database = filepath.Join(dir, "scope.db", "below-a-file")
	if _, err := Start(ctx, o); err == nil {
		t.Error("started without a database")
	}
}
