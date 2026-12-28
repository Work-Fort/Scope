// SPDX-License-Identifier: Apache-2.0

// Package hardwarekey uses a hardware key inside the WorkFort application. See
// docs/hardware-key.md. It is the Go version of crates/hardware-key.
//
// It knows no app shell, web view or phone API. A shell gives it three things: a
// [BindingSource] that fetches the authenticated request, a transport that moves
// bytes to the key (package device), and a native screen that shows a [Review] and
// returns the person's [Consent] (package screen).
//
// Three capabilities, which never stand in for one another:
//   - [Approve]: a fresh challenge signed by a separately enrolled FIDO2 credential.
//   - [SignCertificate]: a P-384 PIV signature over a checked TBSCertificate.
//   - [Unlock]: a P-256 PIV key agreement that re-seals one secret.
//
// Web content can only name a request ([RequestID]) and read its [Status].
//
// Buffers with a PIN, a shared secret or decrypted data are overwritten after use.
// What Go's runtime, the age library and the systems copy is beyond that.
package hardwarekey
