// SPDX-License-Identifier: Apache-2.0

package hardwarekey

import (
	"errors"
	"fmt"
)

// PINKind is one of a key's PINs, by the name that people read. A YubiKey has both, each
// with tries of its own.
type PINKind string

const (
	PIVPIN   PINKind = "PIV PIN"
	FIDO2PIN PINKind = "FIDO2 PIN"
)

// Error says why an operation stopped. It never holds a PIN, key material or
// decrypted data, so it can be logged and shown. Errors can be compared with ==.
type Error struct {
	// Code is a fixed word for the status that web content may read.
	Code string
	// Why is a constant text of the program.
	Why string
	// PIN is which of the key's PINs was wrong or is blocked. Only for these two.
	PIN PINKind
	// Retries is how many tries the PIN has left, or -1. Only for a wrong PIN.
	Retries int
	// Status is what the key answered. 0: something that can't be read.
	Status uint16
}

var (
	// ErrCancelled: the person cancelled.
	ErrCancelled = Error{Code: "cancelled"}
	// ErrRemoved: the key was unplugged or left the NFC field.
	ErrRemoved = Error{Code: "removed"}
	// ErrTouchTimeout: nobody touched the key in time.
	ErrTouchTimeout = Error{Code: "touch_timeout"}
	// ErrNoDevice: no key is connected.
	ErrNoDevice = Error{Code: "no_device"}
	// ErrNoPermission: the system or the app may not use the key's interface.
	ErrNoPermission = Error{Code: "no_permission"}
	// ErrWrongKey: this isn't the key the request names.
	ErrWrongKey = Error{Code: "wrong_key"}
	// ErrOutcomeUnknown: the key may have acted, but the result is unknown. Only the
	// authenticated status of the request can settle it.
	ErrOutcomeUnknown = Error{Code: "outcome_unknown"}
	// ErrAlreadyDone: this request was already carried out.
	ErrAlreadyDone = Error{Code: "already_done"}
	// ErrStorage: local state couldn't be read or written.
	ErrStorage = Error{Code: "storage"}

	errUnreadable = Device(0)
)

const (
	codeUnsupported = "unsupported"
	codeWrongPIN    = "wrong_pin"
	codePINBlocked  = "pin_blocked"
	codeStale       = "stale"
	codeRejected    = "rejected"
	codeService     = "service"
	codeDevice      = "device"
)

// Unsupported: the key or the system lacks something the operation needs.
func Unsupported(what string) Error { return Error{Code: codeUnsupported, Why: what} }

// WrongPIN: the key refused the PIN. It is never sent a second time.
func WrongPIN(pin PINKind, retries int) Error {
	return Error{Code: codeWrongPIN, PIN: pin, Retries: retries}
}

// PINBlocked: the key accepts this PIN no more until it is unblocked.
func PINBlocked(pin PINKind) Error { return Error{Code: codePINBlocked, PIN: pin} }

// Stale: the request expired, or changed after it was shown.
func Stale(why string) Error { return Error{Code: codeStale, Why: why} }

// Rejected: the request isn't what it has to be.
func Rejected(why string) Error { return Error{Code: codeRejected, Why: why} }

// Service: the request couldn't be fetched, or the result not delivered.
func Service(why string) Error { return Error{Code: codeService, Why: why} }

// Device: the key answered something unexpected.
func Device(status uint16) Error { return Error{Code: codeDevice, Status: status} }

func (e Error) Error() string {
	switch e.Code {
	case ErrCancelled.Code:
		return "Cancelled."
	case ErrRemoved.Code:
		return "The key was removed before it finished."
	case ErrTouchTimeout.Code:
		return "The key wasn't touched in time."
	case ErrNoDevice.Code:
		return "No hardware key found."
	case ErrNoPermission.Code:
		return "WorkFort may not use the hardware key."
	case codeUnsupported:
		return "Not supported: " + e.Why + "."
	case ErrWrongKey.Code:
		return "This isn't the key that the request names."
	case codeWrongPIN:
		switch {
		case e.Retries == 1:
			return fmt.Sprintf("Wrong %s. 1 try left.", e.PIN)
		case e.Retries >= 0:
			return fmt.Sprintf("Wrong %s. %d tries left.", e.PIN, e.Retries)
		}
		return fmt.Sprintf("Wrong %s.", e.PIN)
	case codePINBlocked:
		return fmt.Sprintf("The %s is blocked.", e.PIN)
	case codeStale:
		return "The request is out of date: " + e.Why + "."
	case codeRejected:
		return "The request was refused: " + e.Why + "."
	case ErrOutcomeUnknown.Code:
		return "It isn't known whether the key finished. WorkFort won't repeat it; check the request's status."
	case ErrAlreadyDone.Code:
		return "This request was already completed."
	case ErrInstalling.Code:
		if e == ErrUploaded {
			return "Certificates uploaded. Installing on the CAs can take up to 10 minutes."
		}
		return "The certificates were delivered. They aren't in use yet."
	case ErrPartialInstall.Code:
		return "Not all certificates are in use yet."
	case codeService:
		return "The service didn't answer: " + e.Why + "."
	case codeDevice:
		return fmt.Sprintf("The key reported error %04x.", e.Status)
	}
	return "WorkFort couldn't save the state of the request."
}

// known makes any error one of ours. The text of another one may say too much, so
// it is dropped.
func known(err error, otherwise Error) Error {
	var e Error
	if errors.As(err, &e) {
		return e
	}
	return otherwise
}
