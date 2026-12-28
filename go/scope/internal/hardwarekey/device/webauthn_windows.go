// SPDX-License-Identifier: Apache-2.0

package device

import (
	"bytes"
	"runtime"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
)

// webAuthn is FIDO2 through webauthn.dll. Windows gives only administrators access to
// the keys themselves; this way needs no such rights. Windows then asks for the PIN and
// the touch in a window of its own.
//
// This is no browser and claims no web origin. Windows signs the hash of the bytes it is
// given, whatever they are, so the credential, the signed statement and its check are
// the same as over CTAP2.
type webAuthn struct {
	getAssertion, freeAssertion, getCancellationID, cancelOperation *windows.Proc
	window                                                          uintptr
}

func withFIDO(window uintptr, work func(hardwarekey.Key) error) error {
	w, err := openWebAuthn(window)
	if err != nil {
		return err
	}
	return work(hardwarekey.Key{System: w})
}

// openWebAuthn loads it at run time: Windows before version 1903 doesn't have it, and
// WorkFort has to start there too. It is looked up in the system's folder only, and
// stays loaded for good.
func openWebAuthn(window uintptr) (*webAuthn, error) {
	missing := hardwarekey.Unsupported("security keys on this version of Windows")
	library, err := windows.LoadLibraryEx("webauthn.dll", 0, windows.LOAD_LIBRARY_SEARCH_SYSTEM32)
	if err != nil {
		return nil, missing
	}
	dll := &windows.DLL{Name: "webauthn.dll", Handle: library}
	w := &webAuthn{window: window}
	for name, to := range map[string]**windows.Proc{
		"WebAuthNAuthenticatorGetAssertion": &w.getAssertion,
		"WebAuthNFreeAssertion":             &w.freeAssertion,
		"WebAuthNGetCancellationId":         &w.getCancellationID,
		"WebAuthNCancelCurrentOperation":    &w.cancelOperation,
	} {
		if *to, err = dll.FindProc(name); err != nil {
			return nil, missing
		}
	}
	return w, nil
}

// The structures and constants of webauthn.h.
const (
	clientDataVersion        = 1
	credentialVersion        = 1
	optionsVersion           = 4 // the first with allowed; Windows doesn't read later fields
	transportUSB             = 1 // WEBAUTHN_CTAP_TRANSPORT_USB
	attachmentCrossPlatform  = 2
	userVerificationRequired = 1
	touchMilliseconds        = 60_000
)

type webAuthnClientData struct {
	version, size uint32
	data          *byte
	hash          *uint16
}

type webAuthnCredential struct {
	version, size uint32
	id            *byte
	kind          *uint16
	transports    uint32
}

type webAuthnCredentials struct {
	count uint32
	list  **webAuthnCredential
}

type webAuthnOptions struct {
	version, timeout uint32
	credentials      struct {
		count uint32
		list  unsafe.Pointer
	}
	extensions struct {
		count uint32
		list  unsafe.Pointer
	}
	attachment, userVerification, flags uint32
	appID                               *uint16
	appIDUsed                           *int32
	cancellation                        *windows.GUID
	allowed                             *webAuthnCredentials
	_                                   [128]byte // later versions' fields
}

type webAuthnAssertion struct {
	version, authenticatorSize uint32
	authenticatorData          *byte
	signatureSize              uint32
	signature                  *byte
	credential                 struct {
		version, size uint32
		id            *byte
		kind          *uint16
	}
}

// webAuthnError reads an HRESULT. Only a clear answer says that the key did not sign.
func webAuthnError(result uint32) error {
	switch result {
	case 0:
		return nil
	case 0x8009_0036, 0x8007_04c7: // NTE_USER_CANCELLED, ERROR_CANCELLED
		return hardwarekey.ErrCancelled
	case 0x8007_05b4: // ERROR_TIMEOUT
		return hardwarekey.ErrTouchTimeout
	case 0x8009_0035: // NTE_DEVICE_NOT_FOUND
		return hardwarekey.ErrNoDevice
	case 0x8009_0011: // NTE_NOT_FOUND: the key doesn't have this credential
		return hardwarekey.ErrWrongKey
	case 0x8009_0029, 0x8009_0027, 0x8007_0032: // NTE_NOT_SUPPORTED, NTE_INVALID_PARAMETER, ERROR_NOT_SUPPORTED
		return hardwarekey.Unsupported("this approval on this Windows or key")
	}
	return hardwarekey.Device(0)
}

func (w *webAuthn) Assert(credentialID, clientData []byte, cancel *hardwarekey.Cancel) (hardwarekey.Assertion, error) {
	none := hardwarekey.Assertion{}
	if len(credentialID) == 0 || len(clientData) == 0 {
		return none, hardwarekey.Unsupported("an empty request")
	}
	cancellation := new(windows.GUID)
	if r, _, _ := w.getCancellationID.Call(uintptr(unsafe.Pointer(cancellation))); uint32(r) != 0 {
		return none, hardwarekey.Unsupported("cancelling on this version of Windows")
	}
	if err := cancel.Check(); err != nil {
		return none, err
	}
	finished, stopped := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(stopped)
		tick := time.NewTicker(100 * time.Millisecond)
		defer tick.Stop()
		for {
			select {
			case <-finished:
				return
			case <-tick.C:
				if cancel.Cancelled() { // again and again, because Windows may not have begun yet
					w.cancelOperation.Call(uintptr(unsafe.Pointer(cancellation)))
				}
			}
		}
	}()
	defer func() { close(finished); <-stopped }()
	return w.ask(credentialID, clientData, cancellation)
}

func (w *webAuthn) ask(credentialID, clientData []byte, cancellation *windows.GUID) (hardwarekey.Assertion, error) {
	none := hardwarekey.Assertion{}
	// Windows follows the pointers inside the structures, so all of it has to stay in place.
	var pin runtime.Pinner
	defer pin.Unpin()
	wide := func(text string) *uint16 {
		p, _ := windows.UTF16PtrFromString(text) // constants without a zero
		pin.Pin(p)
		return p
	}
	pin.Pin(&credentialID[0])
	pin.Pin(&clientData[0])
	pin.Pin(cancellation)
	data := &webAuthnClientData{version: clientDataVersion, size: uint32(len(clientData)), data: &clientData[0], hash: wide("SHA-256")}
	// Only this credential on a USB key: no phone and no Windows Hello instead.
	one := &webAuthnCredential{version: credentialVersion, size: uint32(len(credentialID)), id: &credentialID[0], kind: wide("public-key"), transports: transportUSB}
	pin.Pin(one)
	list := &one
	pin.Pin(list)
	allowed := &webAuthnCredentials{count: 1, list: list}
	pin.Pin(allowed)
	options := &webAuthnOptions{version: optionsVersion, timeout: touchMilliseconds, attachment: attachmentCrossPlatform,
		userVerification: userVerificationRequired, cancellation: cancellation, allowed: allowed}
	var answer *webAuthnAssertion
	r, _, _ := w.getAssertion.Call(w.window, uintptr(unsafe.Pointer(wide(hardwarekey.RPID))), uintptr(unsafe.Pointer(data)),
		uintptr(unsafe.Pointer(options)), uintptr(unsafe.Pointer(&answer)))
	if err := webAuthnError(uint32(r)); err != nil {
		return none, err
	}
	if answer == nil {
		return none, hardwarekey.Device(0)
	}
	defer w.freeAssertion.Call(uintptr(unsafe.Pointer(answer)))
	copied := func(start *byte, n uint32) []byte {
		if start == nil {
			return nil
		}
		return bytes.Clone(unsafe.Slice(start, n))
	}
	// Some versions leave out the ID when only one credential was allowed.
	if id := copied(answer.credential.id, answer.credential.size); len(id) > 0 && !bytes.Equal(id, credentialID) {
		return none, hardwarekey.ErrWrongKey
	}
	return hardwarekey.Assertion{AuthenticatorData: copied(answer.authenticatorData, answer.authenticatorSize),
		Signature: copied(answer.signature, answer.signatureSize)}, nil
}
