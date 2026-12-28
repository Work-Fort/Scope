// SPDX-License-Identifier: Apache-2.0

//go:build linux && cgo && !osusergo

package sudoapprover

// nss: accounts are looked up through the C library, so also those of a directory service.
const nss = true
