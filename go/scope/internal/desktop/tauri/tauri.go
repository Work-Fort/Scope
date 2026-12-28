// SPDX-License-Identifier: Apache-2.0

// Package tauri keeps the Go and the Tauri app of WorkFort from running at the same
// time while a user changes from one to the other: both use the same database, tokens and
// containers. It speaks the protocol of tauri-plugin-single-instance 2.4, so the Tauri
// app takes a start of this one as a second start of itself, and the other way round.
//
// It goes when the Tauri app does. desktop.Acquire is what the Go app's own starts use.
package tauri

import (
	"errors"
	"os"
)

// ErrRunning: the Tauri app runs and took this start, which should end now, successfully.
var ErrRunning = errors.New("the Tauri app is running")

// identifier is the Tauri app's.
const identifier = "com.workfort.app"

// Claim takes the Tauri app's place until release is called, or hands this start to the
// one that runs and returns ErrRunning. second gets the arguments of later starts of the
// Tauri app, without the program's name, on a goroutine of its own. Any other error means
// that a Tauri app can start beside this one.
func Claim(second func(args []string)) (release func(), err error) {
	return claim(identifier, func(args []string) {
		if len(args) > 0 {
			args = args[1:]
		}
		second(args)
	})
}

func workingDir() string {
	dir, _ := os.Getwd()
	return dir
}
