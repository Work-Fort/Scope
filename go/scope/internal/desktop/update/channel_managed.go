// SPDX-License-Identifier: Apache-2.0

//go:build !direct_download || appstore

package update

// SelfUpdate: someone else installs this program: pacman, a container engine or an app
// store. It says that there is a newer release and restarts once its file was replaced.
// What finds, gets or starts an installer isn't in the program: such code belongs in a
// file with the tag direct_download. This is the default, so a build that forgets to
// choose can't update itself behind a package manager.
const SelfUpdate = false

func offer(*Latest, []asset, string, string) {}
