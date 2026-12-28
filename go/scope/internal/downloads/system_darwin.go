// SPDX-License-Identifier: Apache-2.0

package downloads

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
)

func downloadDir() (string, error) {
	home, err := os.UserHomeDir()
	return filepath.Join(home, "Downloads"), err
}

// reveal selects the file in Finder. The path is absolute, so it is no option.
func reveal(ctx context.Context, path string) error {
	return exec.CommandContext(ctx, "/usr/bin/open", "-R", path).Run()
}
