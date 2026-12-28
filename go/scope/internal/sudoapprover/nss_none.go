// SPDX-License-Identifier: Apache-2.0

//go:build linux && (!cgo || osusergo)

package sudoapprover

// nss: without cgo, os/user reads /etc/passwd and /etc/group only. A group from a directory
// service that amounts to root would then go unnoticed, so such a build looks nobody up.
const nss = false
