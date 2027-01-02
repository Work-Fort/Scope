// SPDX-License-Identifier: Apache-2.0

//go:build !linux

// Command workfort-device is for Linux only, for now.
package main

import (
	"fmt"
	"os"
)

func main() {
	fmt.Fprintln(os.Stderr, "Linux only for now")
	os.Exit(1)
}
