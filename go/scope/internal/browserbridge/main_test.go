// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"os"
	"testing"
)

// TestMain is also the stand-in browser that isolated_test.go starts.
func TestMain(m *testing.M) {
	if os.Getenv(standInEnv) != "" {
		standInBrowser()
	}
	os.Exit(m.Run())
}
