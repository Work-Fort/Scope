// SPDX-License-Identifier: Apache-2.0

//go:build !desktop || !(linux || darwin || windows)

package desktop

import "errors"

type noIcon struct{}

func newIcon() icon { return noIcon{} }

func (noIcon) start(func(string), func()) error {
	return errors.New("this build of WorkFort has no tray icon")
}
func (noIcon) render([]Item) {}
func (noIcon) stop()         {}
