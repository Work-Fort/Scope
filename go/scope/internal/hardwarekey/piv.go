// SPDX-License-Identifier: Apache-2.0

package hardwarekey

import (
	"bytes"
	"encoding/binary"
	"errors"
)

// PIV (NIST SP 800-73-4) with YubiKey's serial number and slot metadata. Only two
// private-key operations exist: signing a P-384 digest and a P-256 key agreement.
// Nothing here writes to a key.

const (
	insVerify       = 0x20
	insAuthenticate = 0x87
	insSelect       = 0xa4
	insGetResponse  = 0xc0
	insMetadata     = 0xf7 // YubiKey's
	insSerial       = 0xf8 // YubiKey's
	pinReference    = 0x80
	maxAnswer       = 16 * 1024
)

var pivAID = []byte{0xa0, 0x00, 0x00, 0x03, 0x08}

// algorithm is PIV's number for it.
type algorithm byte

const (
	eccP256 algorithm = 0x11
	eccP384 algorithm = 0x14
)

func (a algorithm) pointLen() int {
	if a == eccP256 {
		return 65
	}
	return 97
}

// PIVKey is a key as it was enrolled. The service names the slot, never web content.
type PIVKey struct {
	Label  string
	Serial uint32
	Slot   byte
	// PublicKey is the uncompressed SEC1 point.
	PublicKey []byte
}

// TouchRule says which touch policies a slot may have. "Never" is always refused.
type TouchRule int

const (
	// TouchAlways: the key asks for a touch each time.
	TouchAlways TouchRule = iota
	// TouchAlwaysOrCached: also "cached", with which the key doesn't ask again for 15
	// seconds after a touch. Such an answer doesn't show that anyone is at the key.
	TouchAlwaysOrCached
)

func (r TouchRule) MarshalText() ([]byte, error) {
	if r == TouchAlwaysOrCached {
		return []byte("always_or_cached"), nil
	}
	return []byte("always"), nil
}

func (r *TouchRule) UnmarshalText(text []byte) error {
	switch string(text) {
	case "always":
		*r = TouchAlways
	case "always_or_cached":
		*r = TouchAlwaysOrCached
	default:
		return errors.New("no such touch rule")
	}
	return nil
}

func (r TouchRule) allows(a algorithm, policy byte) bool {
	switch policy {
	case 2:
		return true
	case 3: // never for signing, whoever asks
		return r == TouchAlwaysOrCached && a == eccP256
	}
	return false
}

// unlockedCard is an open PIV application on the enrolled key, with the PIN accepted.
type unlockedCard struct {
	card      card
	slot      byte
	algorithm algorithm
}

// unlockCard checks that this is the enrolled key, then sends the PIN, once. On another
// key only the serial number is read: no slot is looked at and no PIN is sent.
func unlockCard(t APDUTransport, key PIVKey, a algorithm, touch TouchRule, pin *PIN, cancel *Cancel) (*unlockedCard, error) {
	defer pin.Wipe()
	if err := checkPIVKey(key, a); err != nil {
		return nil, err
	}
	if err := cancel.Check(); err != nil {
		return nil, err
	}
	c := card{t}
	if err := c.selectPIV(); err != nil {
		return nil, err
	}
	serial, err := c.serial()
	if err != nil {
		return nil, err
	}
	if serial != key.Serial {
		return nil, ErrWrongKey
	}
	slot, err := c.metadata(key.Slot)
	if err != nil {
		return nil, err
	}
	if slot.algorithm != byte(a) || !bytes.Equal(slot.publicKey, key.PublicKey) {
		return nil, ErrWrongKey
	}
	if slot.pinPolicy <= 1 || !touch.allows(a, slot.touchPolicy) {
		return nil, Unsupported("the slot's PIN or touch policy")
	}
	if err := cancel.Check(); err != nil {
		return nil, err
	}
	if err := c.verify(pin); err != nil {
		return nil, err
	}
	return &unlockedCard{c, key.Slot, a}, nil
}

// checkPIVKey says which slots a request may name at all.
func checkPIVKey(key PIVKey, a algorithm) error {
	retired := key.Slot >= 0x82 && key.Slot <= 0x95
	if !retired && !(a == eccP256 && key.Slot == 0x9d) && !(a == eccP384 && key.Slot == 0x9c) {
		return Rejected("the slot isn't meant for this operation")
	}
	if len(key.PublicKey) != a.pointLen() || key.PublicKey[0] != 4 {
		return Rejected("the enrolled public key isn't valid")
	}
	return nil
}

// signP384 asks for a touch and returns an ASN.1 ECDSA signature.
func (u *unlockedCard) signP384(digest [48]byte) ([]byte, error) {
	if u.algorithm != eccP384 {
		return nil, Unsupported("signing with this key")
	}
	return u.authenticate(0x81, digest[:])
}

// agreeP256 returns the shared x-coordinate, for the caller to overwrite. It asks for
// a touch, unless the slot caches an earlier one.
func (u *unlockedCard) agreeP256(point []byte) ([]byte, error) {
	if u.algorithm != eccP256 {
		return nil, Unsupported("key agreement with this key")
	}
	shared, err := u.authenticate(0x85, point)
	if err != nil {
		return nil, err
	}
	if len(shared) != 32 {
		clear(shared)
		return nil, errUnreadable
	}
	return shared, nil
}

func (u *unlockedCard) authenticate(tag byte, input []byte) ([]byte, error) {
	data := tlv(0x7c, append([]byte{0x82, 0x00}, tlv(tag, input)...))
	answer, err := u.card.command(insAuthenticate, byte(u.algorithm), u.slot, data)
	defer clear(answer)
	if err == Device(0x6982) {
		return nil, ErrTouchTimeout // the PIN was just accepted, so what is missing is the touch
	}
	if err != nil {
		return nil, err
	}
	template, ok := findTLV(answer, 0x7c)
	if !ok {
		return nil, errUnreadable
	}
	result, ok := findTLV(template, 0x82)
	if !ok {
		return nil, errUnreadable
	}
	return bytes.Clone(result), nil
}

type metadata struct {
	algorithm, pinPolicy, touchPolicy byte
	publicKey                         []byte
}

type card struct{ t APDUTransport }

func (c card) command(ins, p1, p2 byte, data []byte) ([]byte, error) {
	return command(c.t, [4]byte{0x00, ins, p1, p2}, data)
}

func isDevice(err error) bool { return known(err, ErrRemoved).Code == codeDevice }

func (c card) selectPIV() error {
	_, err := c.command(insSelect, 0x04, 0x00, pivAID)
	if err != nil && isDevice(err) {
		return Unsupported("a key without PIV")
	}
	return err
}

func (c card) serial() (uint32, error) {
	answer, err := c.command(insSerial, 0, 0, nil)
	if err != nil && isDevice(err) {
		return 0, Unsupported("a key without a readable serial number")
	}
	if err != nil {
		return 0, err
	}
	if len(answer) != 4 {
		return 0, errUnreadable
	}
	return binary.BigEndian.Uint32(answer), nil
}

func (c card) metadata(slot byte) (m metadata, err error) {
	answer, err := c.command(insMetadata, 0, slot, nil)
	switch {
	case err == Device(0x6a88) || err == Device(0x6a82):
		return m, ErrWrongKey
	case err != nil && isDevice(err):
		return m, Unsupported("a key with firmware older than 5.3")
	case err != nil:
		return m, err
	}
	number, _ := findTLV(answer, 0x01)
	policy, _ := findTLV(answer, 0x02)
	public, _ := findTLV(answer, 0x04)
	point, ok := findTLV(public, 0x86)
	if len(number) < 1 || len(policy) < 2 || !ok {
		return m, errUnreadable
	}
	return metadata{number[0], policy[0], policy[1], point}, nil
}

func (c card) verify(pin *PIN) error {
	defer pin.Wipe()
	// PIV PINs are 6 to 8 characters, padded with 0xff. A PIN of another length would
	// only use up a try.
	if pin == nil || len(pin.bytes) < 6 || len(pin.bytes) > 8 {
		return WrongPIN(PIVPIN, -1)
	}
	padded := bytes.Repeat([]byte{0xff}, 8)
	defer clear(padded)
	copy(padded, pin.bytes)
	_, err := c.command(insVerify, 0, pinReference, padded)
	if err == nil {
		return nil
	}
	e := known(err, ErrRemoved)
	switch {
	case e == Device(0x63c0) || e == Device(0x6983):
		return PINBlocked(PIVPIN)
	case e.Code == codeDevice && e.Status > 0x63c0 && e.Status <= 0x63cf:
		return WrongPIN(PIVPIN, int(e.Status&0x0f))
	}
	return e
}

// command sends a command, in chained parts if it is long, and collects the answer,
// which the caller overwrites if it is secret.
func command(t APDUTransport, header [4]byte, data []byte) (answer []byte, err error) {
	defer func() {
		if err != nil {
			clear(answer)
			answer = nil
		}
	}()
	class, ins := header[0], header[1]
	send := func(apdu []byte) (uint16, error) {
		part, err := t.Transmit(apdu)
		defer clear(part)
		if err != nil {
			return 0, err
		}
		split := len(part) - 2
		if split < 0 || len(answer)+split > maxAnswer {
			return 0, errUnreadable
		}
		// Never grows in place, so that no copy is left behind.
		joined := append(append(make([]byte, 0, len(answer)+split), answer...), part[:split]...)
		clear(answer)
		answer = joined
		return binary.BigEndian.Uint16(part[split:]), nil
	}
	var status uint16
	for first := true; first || len(data) > 0; first = false {
		part := data[:min(len(data), 255)]
		data = data[len(part):]
		last := len(data) == 0
		apdu := append(make([]byte, 0, len(part)+6), class, ins, header[2], header[3])
		if !last {
			apdu[0] |= 0x10
		}
		if len(part) > 0 {
			apdu = append(append(apdu, byte(len(part))), part...)
		}
		if last && ins != insVerify {
			apdu = append(apdu, 0)
		}
		status, err = send(apdu)
		clear(apdu)
		if err != nil {
			return answer, err
		}
		if !last && status != 0x9000 {
			return answer, Device(status)
		}
	}
	for more := 0; status>>8 == 0x61; more++ {
		if more > maxAnswer/64 { // a key that never ends its answer
			return answer, errUnreadable
		}
		if status, err = send([]byte{class, insGetResponse, 0, 0, byte(status)}); err != nil {
			return answer, err
		}
	}
	if status != 0x9000 {
		return answer, Device(status)
	}
	return answer, nil
}

// tlv is a BER-TLV with a one-byte tag.
func tlv(tag byte, value []byte) []byte {
	out := append(make([]byte, 0, len(value)+4), tag)
	switch n := len(value); {
	case n < 0x80:
		out = append(out, byte(n))
	case n <= 0xff:
		out = append(out, 0x81, byte(n))
	default:
		out = append(out, 0x82, byte(n>>8), byte(n))
	}
	return append(out, value...)
}

// findTLV returns the value of the first field with this one-byte tag, inside data.
func findTLV(data []byte, tag byte) ([]byte, bool) {
	for len(data) >= 2 {
		found, n, rest := data[0], int(data[1]), data[2:]
		switch {
		case n < 0x80:
		case n == 0x81 && len(rest) >= 1:
			n, rest = int(rest[0]), rest[1:]
		case n == 0x82 && len(rest) >= 2:
			n, rest = int(binary.BigEndian.Uint16(rest)), rest[2:]
		default:
			return nil, false
		}
		if n > len(rest) {
			return nil, false
		}
		if found == tag {
			return rest[:n:n], true
		}
		data = rest[n:]
	}
	return nil, false
}
