// SPDX-License-Identifier: Apache-2.0

//go:build !windows

package nativemessaging

// userRegistry: only Windows has one, and only its places name a key.
var userRegistry registry
