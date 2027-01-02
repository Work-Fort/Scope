// SPDX-License-Identifier: Apache-2.0

package hardwarekey

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"slices"
	"strings"

	"github.com/fxamacker/cbor/v2"
)

// Approving with a FIDO2 key, over CTAP2.
//
// Raw CTAP2 proves nothing about a web origin, so this never claims one. The credential
// is enrolled for [RPID], which no website can have, and signs a statement of its own
// ([ClientDataHash]) that no WebAuthn verifier accepts. The proof is the signature over
// a fresh challenge; PRF (hmac-secret) output proves nothing here and isn't requested.

// RPID is not a domain name, so no web page can use or imitate this credential.
const RPID = "workfort-native-approval:v1"

const approvalDomain = "workfort native hardware-key approval v1"

const (
	ctapGetAssertion = 0x02
	ctapGetInfo      = 0x04
	ctapClientPIN    = 0x06
	flagPresent      = 0x01
	flagVerified     = 0x04
)

// Approval is what the service wants approved, in words, with its single-use challenge.
type Approval struct {
	Action    string
	Challenge [32]byte
}

// FIDOKey is a credential enrolled for [RPID], apart from any passkey.
type FIDOKey struct {
	Label        string
	CredentialID []byte
	// PublicKey is the uncompressed SEC1 P-256 point.
	PublicKey []byte
	// SignCount is the last signature counter that the verifier saw.
	SignCount uint32
}

type Assertion struct{ AuthenticatorData, Signature []byte }

// ClientDataHash is what the key signs: this request, in this revision, with this
// challenge and exactly this content.
func ClientDataHash(bindingDigest [32]byte, approval Approval) [32]byte {
	return sha256.Sum256(clientData(bindingDigest, approval))
}

// clientData is what ClientDataHash hashes, for a system that wants to hash it itself.
func clientData(bindingDigest [32]byte, approval Approval) []byte {
	out := binary.BigEndian.AppendUint32(nil, uint32(len(approvalDomain)))
	return slices.Concat(out, []byte(approvalDomain), approval.Challenge[:], bindingDigest[:])
}

// VerifyApproval is the verifier's check. The app runs it too, before it reports a
// success. Whether the challenge is still unused is for the verifier to know.
func VerifyApproval(key FIDOKey, clientDataHash [32]byte, a Assertion) error {
	data := a.AuthenticatorData
	rp := sha256.Sum256([]byte(RPID))
	if len(data) < 37 || !bytes.Equal(data[:32], rp[:]) {
		return Rejected("the approval is for something else")
	}
	if data[32]&(flagPresent|flagVerified) != flagPresent|flagVerified {
		return Rejected("the key didn't check the PIN and a touch")
	}
	count := binary.BigEndian.Uint32(data[33:])
	if (count != 0 || key.SignCount != 0) && count <= key.SignCount {
		return Rejected("the key's counter went back")
	}
	public, err := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), key.PublicKey)
	hash := sha256.Sum256(slices.Concat(data, clientDataHash[:]))
	if err != nil || !ecdsa.VerifyASN1(public, hash[:], a.Signature) {
		return Rejected("the approval's signature isn't valid")
	}
	return nil
}

type credential struct {
	ID   []byte `cbor:"id"`
	Type string `cbor:"type"`
}

type coseKey struct {
	Type      int    `cbor:"1,keyasint"`
	Algorithm int    `cbor:"3,keyasint"`
	Curve     int    `cbor:"-1,keyasint"`
	X         []byte `cbor:"-2,keyasint"`
	Y         []byte `cbor:"-3,keyasint"`
}

type assertionRequest struct {
	RPID     string          `cbor:"1,keyasint"`
	Hash     []byte          `cbor:"2,keyasint"`
	Allowed  []credential    `cbor:"3,keyasint"`
	Options  map[string]bool `cbor:"5,keyasint"`
	Proof    []byte          `cbor:"6,keyasint,omitempty"`
	Protocol int             `cbor:"7,keyasint,omitempty"`
}

type pinRequest struct {
	Protocol    int      `cbor:"1,keyasint"`
	Command     int      `cbor:"2,keyasint"`
	Agreement   *coseKey `cbor:"3,keyasint,omitempty"`
	PINHash     []byte   `cbor:"6,keyasint,omitempty"`
	Permissions int      `cbor:"9,keyasint,omitempty"`
	RPID        string   `cbor:"10,keyasint,omitempty"`
}

var (
	cborOut = must(cbor.CTAP2EncOptions().EncMode())
	cborIn  = must(cbor.DecOptions{MaxNestedLevels: 8, MaxArrayElements: 1024, MaxMapPairs: 1024}.DecMode())
)

func must[T any](x T, err error) T {
	if err != nil {
		panic(err) // constant options
	}
	return x
}

// assertByKey checks that the key has the credential, sends the PIN once, and asks for
// the touch. dispatch is called right before that.
func assertByKey(t CTAPTransport, key FIDOKey, hash [32]byte, pin *PIN, cancel *Cancel, dispatch func() error) (a Assertion, err error) {
	defer pin.Wipe()
	if err := cancel.Check(); err != nil {
		return a, err
	}
	var info struct {
		Versions  []string        `cbor:"1,keyasint"`
		Options   map[string]bool `cbor:"4,keyasint"`
		Protocols []uint64        `cbor:"6,keyasint"`
	}
	if err := ctapCall(t, ctapGetInfo, nil, &info, cancel); err != nil {
		return a, err
	}
	if !slices.ContainsFunc(info.Versions, func(v string) bool { return strings.HasPrefix(v, "FIDO_2") }) {
		return a, Unsupported("a key without FIDO2")
	}
	if !info.Options["clientPin"] {
		return a, Unsupported("a FIDO2 key without a PIN")
	}
	var protocol pinProtocol
	switch {
	case slices.Contains(info.Protocols, 2):
		protocol = 2
	case slices.Contains(info.Protocols, 1):
		protocol = 1
	default:
		return a, Unsupported("the key's PIN protocol")
	}

	// Without a touch or PIN, so that a wrong key never gets the PIN.
	request := assertionRequest{RPID: RPID, Hash: hash[:], Allowed: []credential{{key.CredentialID, "public-key"}}, Options: map[string]bool{"up": false}}
	if err := ctapCall(t, ctapGetAssertion, request, nil, cancel); err != nil {
		return a, err
	}

	token, err := pinToken(t, protocol, info.Options["pinUvAuthToken"], pin, cancel)
	if err != nil {
		return a, err
	}
	request.Options, request.Proof, request.Protocol = map[string]bool{"up": true}, protocol.authenticate(token, hash[:]), int(protocol)
	clear(token)
	if err := cancel.Check(); err != nil {
		return a, err
	}
	if err := dispatch(); err != nil {
		return a, err
	}
	var answer struct {
		Credential *credential `cbor:"1,keyasint"`
		Data       []byte      `cbor:"2,keyasint"`
		Signature  []byte      `cbor:"3,keyasint"`
	}
	if err := ctapCall(t, ctapGetAssertion, request, &answer, cancel); err != nil {
		return a, err
	}
	if answer.Credential != nil && !bytes.Equal(answer.Credential.ID, key.CredentialID) {
		return a, ErrWrongKey
	}
	if answer.Data == nil || answer.Signature == nil {
		return a, errUnreadable
	}
	a = Assertion{answer.Data, answer.Signature}
	return a, VerifyApproval(key, hash, a)
}

// assertBySystem is the same approval through the system's own FIDO2 service, which asks
// for the PIN and the touch. Its answer has to pass the same check.
func assertBySystem(s SystemFIDO, key FIDOKey, bindingDigest [32]byte, approval Approval, cancel *Cancel, dispatch func() error) (Assertion, error) {
	if err := cancel.Check(); err != nil {
		return Assertion{}, err
	}
	data := clientData(bindingDigest, approval)
	hash := sha256.Sum256(data)
	if err := dispatch(); err != nil {
		return Assertion{}, err
	}
	a, err := s.Assert(bytes.Clone(key.CredentialID), data, cancel)
	if err != nil {
		return Assertion{}, err
	}
	return a, VerifyApproval(key, hash, a)
}

func pinToken(t CTAPTransport, protocol pinProtocol, permissions bool, pin *PIN, cancel *Cancel) ([]byte, error) {
	defer pin.Wipe()
	var answer struct {
		Agreement *coseKey `cbor:"1,keyasint"`
	}
	if err := ctapCall(t, ctapClientPIN, pinRequest{Protocol: int(protocol), Command: 2}, &answer, cancel); err != nil {
		return nil, err
	}
	if answer.Agreement == nil || len(answer.Agreement.X) != 32 || len(answer.Agreement.Y) != 32 {
		return nil, errUnreadable
	}
	theirs, err := ecdh.P256().NewPublicKey(slices.Concat([]byte{4}, answer.Agreement.X, answer.Agreement.Y))
	if err != nil {
		return nil, errUnreadable
	}
	ours, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, errUnreadable
	}
	z, err := ours.ECDH(theirs)
	if err != nil {
		return nil, errUnreadable
	}
	shared := protocol.derive(z)
	clear(z)
	defer clear(shared)

	hash := sha256.Sum256(pin.bytes)
	pin.Wipe()
	sealed := protocol.encrypt(shared, hash[:16])
	clear(hash[:])
	point := ours.PublicKey().Bytes()
	request := pinRequest{Protocol: int(protocol), Command: 5, PINHash: sealed,
		Agreement: &coseKey{Type: 2, Algorithm: -25, Curve: 1, X: point[1:33], Y: point[33:]}}
	if permissions {
		// getAssertion for this RP ID only.
		request.Command, request.Permissions, request.RPID = 9, 2, RPID
	}
	var given struct {
		Token []byte `cbor:"2,keyasint"`
	}
	err = ctapCall(t, ctapClientPIN, request, &given, cancel)
	if known(err, errUnreadable).Code == codeWrongPIN && err != nil {
		return nil, WrongPIN(FIDO2PIN, pinRetries(t, protocol, cancel))
	}
	if err != nil {
		return nil, err
	}
	return protocol.decrypt(shared, given.Token)
}

// pinRetries only reads the counter; it sends no PIN.
func pinRetries(t CTAPTransport, protocol pinProtocol, cancel *Cancel) int {
	var answer struct {
		Retries *uint8 `cbor:"3,keyasint"`
	}
	err := ctapCall(t, ctapClientPIN, pinRequest{Protocol: int(protocol), Command: 1}, &answer, cancel)
	if err != nil || answer.Retries == nil {
		return -1
	}
	return int(*answer.Retries)
}

func ctapCall(t CTAPTransport, code byte, parameters, out any, cancel *Cancel) error {
	message := []byte{code}
	if parameters != nil {
		body, err := cborOut.Marshal(parameters)
		if err != nil {
			return errUnreadable
		}
		message = append(message, body...)
	}
	answer, err := t.Exchange(message, cancel)
	defer clear(answer)
	if err != nil {
		return err
	}
	if len(answer) == 0 {
		return errUnreadable
	}
	switch status := answer[0]; status {
	case 0x00:
		if out == nil || len(answer) == 1 {
			return nil
		}
		if _, err := cborIn.UnmarshalFirst(answer[1:], out); err != nil {
			return errUnreadable
		}
		return nil
	case 0x2e, 0x22:
		return ErrWrongKey
	case 0x27, 0x2d:
		return ErrCancelled
	case 0x2f, 0x3a:
		return ErrTouchTimeout
	case 0x31:
		return WrongPIN(FIDO2PIN, -1)
	case 0x32, 0x34:
		return PINBlocked(FIDO2PIN)
	case 0x35:
		return Unsupported("a FIDO2 key without a PIN")
	default:
		return Device(uint16(status))
	}
}

// pinProtocol is 1 or 2: the PIN/UV auth protocols of CTAP 2.1, 6.5.6 and 6.5.7.
type pinProtocol int

// derive returns the AES key of the shared secret. Its HMAC key is only for changing PINs.
func (p pinProtocol) derive(z []byte) []byte {
	if p == 1 {
		key := sha256.Sum256(z)
		return key[:]
	}
	return must(hkdf.Key(sha256.New, z, make([]byte, 32), "CTAP2 AES key", 32)) // a valid length
}

func (p pinProtocol) encrypt(shared, plain []byte) []byte {
	iv := make([]byte, aes.BlockSize)
	if p == 2 {
		rand.Read(iv) // never fails
	}
	sealed := make([]byte, len(plain))
	cipher.NewCBCEncrypter(must(aes.NewCipher(shared)), iv).CryptBlocks(sealed, plain)
	if p == 1 {
		return sealed
	}
	return append(iv, sealed...)
}

func (p pinProtocol) decrypt(shared, sealed []byte) ([]byte, error) {
	iv := make([]byte, aes.BlockSize)
	if p == 2 {
		if len(sealed) < aes.BlockSize {
			return nil, errUnreadable
		}
		iv, sealed = sealed[:aes.BlockSize], sealed[aes.BlockSize:]
	}
	if n := len(sealed); n != 32 && (p == 2 || n != 16) { // the tokens that CTAP knows
		return nil, errUnreadable
	}
	plain := make([]byte, len(sealed))
	cipher.NewCBCDecrypter(must(aes.NewCipher(shared)), iv).CryptBlocks(plain, sealed)
	return plain, nil
}

func (p pinProtocol) authenticate(token, message []byte) []byte {
	mac := hmac.New(sha256.New, token)
	mac.Write(message)
	tag := mac.Sum(nil)
	if p == 1 {
		return tag[:16]
	}
	return tag
}

// NFCCTAP is CTAP2 over a smart card connection: NFC.
type NFCCTAP struct{ t APDUTransport }

func OpenNFCCTAP(t APDUTransport) (*NFCCTAP, error) {
	_, err := command(t, [4]byte{0x00, 0xa4, 0x04, 0x00}, []byte{0xa0, 0x00, 0x00, 0x06, 0x47, 0x2f, 0x00, 0x01})
	if err != nil && isDevice(err) {
		return nil, Unsupported("a key without FIDO2")
	}
	if err != nil {
		return nil, err
	}
	return &NFCCTAP{t}, nil
}

func (n *NFCCTAP) Exchange(request []byte, cancel *Cancel) ([]byte, error) {
	if err := cancel.Check(); err != nil {
		return nil, err
	}
	return command(n.t, [4]byte{0x80, 0x10, 0x00, 0x00}, request)
}
