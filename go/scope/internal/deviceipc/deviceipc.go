// SPDX-License-Identifier: Apache-2.0

// Package deviceipc is what the desktop app and the root service of an enrolled computer
// (workfort-device) agree on: where the service is, and what the one action that asks for
// an admin's password reads and answers. Nothing here ends an enrollment, and nothing
// here runs a command.
package deviceipc

const (
	// Socket has a LocalDeviceStatus for everybody who uses the computer, as a line each
	// time that it changes, and takes a RestartDecision.
	Socket = "/run/workfort-device/status.sock"
	// StatusFile has the last one, for when the service isn't running. Only root writes it.
	StatusFile = "/var/lib/workfort-device/status.json"

	// EnrollAction is the only argument that pkexec's action allows. What to enroll in
	// goes to its standard input, as an EnrollRequest.
	EnrollAction = "enroll-from-desktop"
	// MaxRequest is the most bytes of an EnrollRequest.
	MaxRequest = 16 << 10
)

// Programs are where packages install the service's program. Both belong to root, and each
// has an action of its own for pkexec.
var Programs = []string{"/usr/bin/workfort-device", "/usr/local/bin/workfort-device"}

// EnrollRequest is what the protected window asks for.
type EnrollRequest struct {
	// Host is where the Fort's devices connect, with a port if it isn't 443.
	Host string `json:"host"`
	// Code is SECRET, which is why it is no argument.
	Code string `json:"code"`
	// FortID is the Fort that the person chose. "": not known, as the code is an admin's.
	FortID string `json:"fort_id,omitempty"`
}

// Outcome is how enrolling ended.
type Outcome string

const (
	Enrolled Outcome = "enrolled"
	// Checking isn't the end: the connection was lost after the Fort was told, and the
	// service is finding out whether the Fort took it.
	Checking Outcome = "checking"
	// BadCode: wrong, expired or used.
	BadCode Outcome = "bad_code"
	// Unreachable: no connection, or no answer that makes sense.
	Unreachable Outcome = "unreachable"
	// Managed: a Fort manages the computer already, and has to release it first.
	Managed Outcome = "managed"
	// Failed: something on this computer.
	Failed Outcome = "failed"
)

// EnrollAnswer is one line of the action's output. The last one counts.
type EnrollAnswer struct {
	Outcome  Outcome `json:"outcome"`
	FortName string  `json:"fort_name,omitempty"`
}
