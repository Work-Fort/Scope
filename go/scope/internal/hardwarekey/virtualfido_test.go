// SPDX-License-Identifier: Apache-2.0

package hardwarekey_test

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

	"github.com/fxamacker/cbor/v2"

	. "github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
)

// virtualFIDO is a FIDO2 key in software, over USB HID and NFC. It follows CTAP 2.1 on
// its own, not with the package's code, so that both sides check each other.
type virtualFIDO struct {
	credential   *ecdsa.PrivateKey
	credentialID []byte
	protocol     uint64
	hasPIN       bool
	retries      int
	count        uint32
	touch        touch
	cancel       *Cancel
	// skipsVerification: signs without having checked the PIN, as a broken key would.
	skipsVerification bool
	pinsSeen, keyUses int
	agreement         *ecdh.PrivateKey
	token             []byte
}

type fields = map[any]any

func random(n int) []byte {
	b := make([]byte, n)
	rand.Read(b)
	return b
}

func newVirtualFIDO(name string) *virtualFIDO {
	return &virtualFIDO{credential: get(ecdsa.GenerateKey(elliptic.P256(), rand.Reader)), credentialID: sha([]byte(name)), protocol: 2, hasPIN: true,
		retries: 8, count: 10, cancel: &Cancel{}, agreement: get(ecdh.P256().GenerateKey(rand.Reader)), token: random(32)}
}

func (v *virtualFIDO) key(label string) FIDOKey {
	return FIDOKey{Label: label, CredentialID: v.credentialID, PublicKey: get(v.credential.PublicKey.Bytes()), SignCount: v.count}
}

func (v *virtualFIDO) run(message []byte) ([]byte, error) {
	var p fields
	if len(message) > 1 {
		check(cbor.Unmarshal(message[1:], &p))
	}
	var answer any
	var code byte
	switch message[0] {
	case 0x04:
		answer = fields{1: []string{"U2F_V2", "FIDO_2_0", "FIDO_2_1"}, 4: fields{"up": true, "clientPin": v.hasPIN, "pinUvAuthToken": v.protocol == 2},
			5: 1200, 6: []uint64{v.protocol}}
	case 0x06:
		answer, code = v.clientPIN(p)
	case 0x02:
		var err error
		if answer, code, err = v.getAssertion(p); err != nil {
			return nil, err
		}
	default:
		code = 0x01
	}
	if code != 0 {
		return []byte{code}, nil
	}
	return concat([]byte{0}, get(cbor.Marshal(answer))), nil
}

func (v *virtualFIDO) aesKey(z []byte) cipher.Block {
	key := sha(z)
	if v.protocol == 2 {
		key = get(hkdf.Key(sha256.New, z, make([]byte, 32), "CTAP2 AES key", 32))
	}
	return get(aes.NewCipher(key))
}

func (v *virtualFIDO) clientPIN(p fields) (any, byte) {
	if p[uint64(1)] != v.protocol {
		panic("another PIN protocol")
	}
	switch command := p[uint64(2)].(uint64); command {
	case 1:
		return fields{3: v.retries}, 0
	case 2:
		point := v.agreement.PublicKey().Bytes()
		return fields{1: fields{1: 2, 3: -25, -1: 1, -2: point[1:33], -3: point[33:]}}, 0
	case 5, 9:
		v.pinsSeen++
		if command == 9 && (p[uint64(9)] != uint64(2) || p[uint64(10)] != RPID) {
			panic("a token for something else")
		}
		theirs := p[uint64(3)].(fields)
		point := concat([]byte{4}, theirs[int64(-2)].([]byte), theirs[int64(-3)].([]byte))
		block := v.aesKey(get(v.agreement.ECDH(get(ecdh.P256().NewPublicKey(point)))))
		sealed, iv := p[uint64(6)].([]byte), make([]byte, 16)
		if v.protocol == 2 {
			iv, sealed = sealed[:16], sealed[16:]
		}
		hash := make([]byte, len(sealed))
		cipher.NewCBCDecrypter(block, iv).CryptBlocks(hash, sealed)
		if v.retries == 0 {
			return nil, 0x32
		}
		if !bytes.Equal(hash, sha([]byte(thePIN))[:16]) {
			if v.retries--; v.retries == 0 {
				return nil, 0x32
			}
			return nil, 0x31
		}
		v.retries = 8
		token := make([]byte, 32)
		cipher.NewCBCEncrypter(block, iv).CryptBlocks(token, v.token)
		if v.protocol == 2 {
			token = concat(iv, token)
		}
		return fields{2: token}, 0
	}
	return nil, 0x3e
}

func (v *virtualFIDO) proof(hash []byte) []byte {
	mac := hmac.New(sha256.New, v.token)
	mac.Write(hash)
	if v.protocol == 1 {
		return mac.Sum(nil)[:16]
	}
	return mac.Sum(nil)
}

func (v *virtualFIDO) getAssertion(p fields) (any, byte, error) {
	if p[uint64(1)] != RPID {
		panic("another RP ID")
	}
	hash := p[uint64(2)].([]byte)
	allowed := p[uint64(3)].([]any)
	if len(allowed) != 1 {
		panic("not exactly one credential")
	}
	if !bytes.Equal(allowed[0].(fields)["id"].([]byte), v.credentialID) {
		return nil, 0x2e, nil
	}
	flags := byte(0)
	if p[uint64(5)].(fields)["up"] == true {
		if proof, _ := p[uint64(6)].([]byte); !bytes.Equal(proof, v.proof(hash)) {
			return nil, 0x33, nil
		}
		switch v.touch {
		case timesOut:
			return nil, 0x2f, nil
		case removed:
			v.keyUses++
			return nil, 0, ErrRemoved
		case cancelled:
			v.cancel.Cancel()
			return nil, 0x2d, nil
		}
		v.keyUses++
		v.count++
		if flags = 0x05; v.skipsVerification {
			flags = 0x01
		}
	}
	data := binary.BigEndian.AppendUint32(append(sha([]byte(RPID)), flags), v.count)
	signature := get(ecdsa.SignASN1(rand.Reader, v.credential, sha(concat(data, hash))))
	return fields{1: fields{"id": v.credentialID, "type": "public-key"}, 2: data, 3: signature}, 0, nil
}

// hid is the key on USB: HID reports, with a keepalive and another program's traffic
// before each answer.
type hid struct {
	key      *virtualFIDO
	incoming []byte
	expected int
	command  byte
	out      []Report
	removed  bool
}

const hidChannel = 0x0102_0304

func (h *hid) send(channel uint32, command byte, data []byte) {
	var r Report
	binary.BigEndian.PutUint32(r[:], channel)
	r[4] = command
	binary.BigEndian.PutUint16(r[5:], uint16(len(data)))
	data = data[copy(r[7:], data):]
	h.out = append(h.out, r)
	for i := byte(0); len(data) > 0; i++ {
		clear(r[4:])
		r[4] = i
		data = data[copy(r[5:], data):]
		h.out = append(h.out, r)
	}
}

func (h *hid) Write(r *Report) error {
	if r[4]&0x80 != 0 {
		h.command, h.expected, h.incoming = r[4], int(binary.BigEndian.Uint16(r[5:])), concat(r[7:])
	} else {
		h.incoming = append(h.incoming, r[5:]...)
	}
	if len(h.incoming) < h.expected {
		return nil
	}
	message := h.incoming[:h.expected]
	switch h.command {
	case 0x86:
		h.send(0xffff_ffff, 0x86, concat(message, []byte{1, 2, 3, 4, 2, 5, 7, 1, 0x05}))
	case 0x90:
		h.send(0x0909_0909, 0x90, []byte("someone else's"))
		h.send(hidChannel, 0xbb, []byte{2})
		answer, err := h.key.run(message)
		if h.removed = err != nil; !h.removed {
			h.send(hidChannel, 0x90, answer)
		}
	}
	return nil
}

func (h *hid) Read(r *Report) (bool, error) {
	if len(h.out) == 0 {
		if h.removed {
			return false, ErrRemoved
		}
		return false, nil
	}
	*r = h.out[0]
	h.out = h.out[1:]
	return true, nil
}

// system is the key behind a system that asks for the PIN itself, as Windows does.
type system struct{ key *virtualFIDO }

func (s system) Assert(credentialID, clientData []byte, _ *Cancel) (Assertion, error) {
	hash := sha(clientData)
	answer, code, err := s.key.getAssertion(fields{uint64(1): RPID, uint64(2): hash, uint64(3): []any{fields{"id": credentialID}},
		uint64(5): fields{"up": true}, uint64(6): s.key.proof(hash)})
	switch {
	case err != nil:
		return Assertion{}, err
	case code == 0x2e:
		return Assertion{}, ErrWrongKey
	case code == 0x2d:
		return Assertion{}, ErrCancelled
	case code == 0x2f:
		return Assertion{}, ErrTouchTimeout
	case code != 0:
		return Assertion{}, Device(uint16(code))
	}
	a := answer.(fields)
	return Assertion{AuthenticatorData: a[2].([]byte), Signature: a[3].([]byte)}, nil
}

// nfc is the key on NFC: CTAP2 in chained APDUs.
type nfc struct {
	key              *virtualFIDO
	chained, pending []byte
}

func (n *nfc) Transmit(apdu []byte) ([]byte, error) {
	var answer []byte
	switch [2]byte(apdu) {
	case [2]byte{0x00, 0xa4}:
		answer = []byte("FIDO_2_0")
	case [2]byte{0x90, 0x10}:
		n.chained = append(n.chained, apduData(apdu)...)
	case [2]byte{0x80, 0x10}:
		all := concat(n.chained, apduData(apdu))
		n.chained = nil
		var err error
		if answer, err = n.key.run(all); err != nil {
			return nil, err
		}
	case [2]byte{0x80, 0xc0}:
		answer, n.pending = n.pending, nil
	default:
		return []byte{0x6d, 0x00}, nil
	}
	status := uint16(0x9000)
	if len(answer) > 200 {
		answer, n.pending = answer[:200:200], answer[200:]
		status = 0x6100 | uint16(min(len(n.pending), 255))
	}
	return binary.BigEndian.AppendUint16(concat(answer), status), nil
}
