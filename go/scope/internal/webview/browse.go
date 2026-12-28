// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package webview

import (
	"errors"
	"net/url"
)

// Browse opens an http(s) address in the system's browser. Anything else is
// refused: the system could take it for a file or a program.
func Browse(address string) error {
	u, err := url.Parse(address)
	if err != nil || u.Scheme != "http" && u.Scheme != "https" || u.Host == "" {
		return errors.New("only http(s) URLs can be opened")
	}
	return browse(u.String())
}
