// SPDX-License-Identifier: Apache-2.0

package hardwarekey_test

import (
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/binary"
	"fmt"

	. "github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
)

const (
	unlockSlot = 0x82
	signSlot   = 0x83
)

// virtualPIV is a PIV key in software, as a card (NFC, PC/SC) and behind CCID (USB). It
// follows the standard on its own, not with the package's code.
type virtualPIV struct {
	number      uint32
	unlock      *ecdh.PrivateKey
	sign        *ecdsa.PrivateKey
	retries     int
	touch       touch
	touchPolicy byte
	// touchCached: touched a moment ago. With policy 3, the key then doesn't ask again.
	touchCached bool
	touches     int // how often it asked for one
	cancel      *Cancel
	hasPIV      bool
	// Counts of what reached the key.
	pinsSeen, slotsRead, keyUses, commands int
	removeAt                               int // at the n-th command
	verified                               bool
	chained, pending                       []byte
}

func newVirtualPIV(number uint32) *virtualPIV {
	return &virtualPIV{number: number, unlock: get(ecdh.P256().GenerateKey(rand.Reader)), sign: get(ecdsa.GenerateKey(elliptic.P384(), rand.Reader)),
		retries: 3, touchPolicy: 2, hasPIV: true, cancel: &Cancel{}}
}

func ber(tag byte, value []byte) []byte {
	switch n := len(value); {
	case n > 255:
		return concat([]byte{tag, 0x82, byte(n >> 8), byte(n)}, value)
	case n > 127:
		return concat([]byte{tag, 0x81, byte(n)}, value)
	default:
		return concat([]byte{tag, byte(n)}, value)
	}
}

func (v *virtualPIV) unlockPoint() []byte { return v.unlock.PublicKey().Bytes() }
func (v *virtualPIV) signPoint() []byte   { return get(v.sign.PublicKey.Bytes()) }
func (v *virtualPIV) unlockKey(label string) PIVKey {
	return PIVKey{Label: label, Serial: v.number, Slot: unlockSlot, PublicKey: v.unlockPoint()}
}
func (v *virtualPIV) signKey(label string) PIVKey {
	return PIVKey{Label: label, Serial: v.number, Slot: signSlot, PublicKey: v.signPoint()}
}

func (v *virtualPIV) run(ins, p1, p2 byte, data []byte) ([]byte, uint16, error) {
	switch ins {
	case 0xa4:
		if !v.hasPIV {
			return nil, 0x6a82, nil
		}
		return ber(0x61, nil), 0x9000, nil
	case 0xf8:
		return binary.BigEndian.AppendUint32(nil, v.number), 0x9000, nil
	case 0xf7:
		v.slotsRead++
		algorithm, point := byte(0x11), v.unlockPoint()
		switch p2 {
		case unlockSlot:
		case signSlot:
			algorithm, point = 0x14, v.signPoint()
		default:
			return nil, 0x6a88, nil
		}
		return concat(ber(1, []byte{algorithm}), ber(2, []byte{2, v.touchPolicy}), ber(3, []byte{1}), ber(4, ber(0x86, point))), 0x9000, nil
	case 0x20:
		v.pinsSeen++
		if v.retries == 0 {
			return nil, 0x6983, nil
		}
		if string(data) != thePIN+"\xff\xff" {
			v.retries--
			return nil, 0x63c0 | uint16(v.retries), nil
		}
		v.retries, v.verified = 3, true
		return nil, 0x9000, nil
	case 0x87:
		return v.authenticate(p1, p2, data)
	}
	return nil, 0x6d00, nil
}

func (v *virtualPIV) authenticate(algorithm, slot byte, data []byte) ([]byte, uint16, error) {
	if !v.verified {
		return nil, 0x6982, nil
	}
	if cached := v.touchPolicy == 3 && v.touchCached; !cached {
		v.touches++
		switch v.touch {
		case given:
			v.touchCached = true
		case timesOut:
			return nil, 0x6982, nil
		case removed:
			v.keyUses++
			return nil, 0, ErrRemoved
		case cancelled:
			v.cancel.Cancel()
		}
	}
	v.keyUses++
	if data[0] != 0x7c || data[2] != 0x82 || data[3] != 0 {
		panic(fmt.Sprintf("unexpected template % x", data))
	}
	input := data[6:]
	var result []byte
	switch {
	case algorithm == 0x11 && slot == unlockSlot && data[4] == 0x85:
		result = get(v.unlock.ECDH(get(ecdh.P256().NewPublicKey(input))))
	case algorithm == 0x14 && slot == signSlot && data[4] == 0x81:
		result = get(ecdsa.SignASN1(rand.Reader, v.sign, input))
	default:
		return nil, 0x6a80, nil
	}
	return ber(0x7c, ber(0x82, result)), 0x9000, nil
}

func apduData(apdu []byte) []byte {
	if len(apdu) > 5 {
		return apdu[5 : 5+int(apdu[4])]
	}
	return nil
}

func (v *virtualPIV) Transmit(apdu []byte) ([]byte, error) {
	v.commands++
	if v.removeAt > 0 && v.commands >= v.removeAt {
		return nil, ErrRemoved
	}
	answer, status := []byte(nil), uint16(0x9000)
	switch data := apduData(apdu); {
	case apdu[1] == 0xc0:
		answer, v.pending = v.pending, nil
	case apdu[0]&0x10 != 0:
		v.chained = append(v.chained, data...)
	default:
		all := concat(v.chained, data)
		v.chained = nil
		var err error
		if answer, status, err = v.run(apdu[1], apdu[2], apdu[3], all); err != nil {
			return nil, err
		}
	}
	// Answers in small parts, so that every read has to put them together.
	if len(answer) > 60 {
		answer, v.pending = answer[:60:60], answer[60:]
		status = 0x6100 | uint16(len(v.pending))
	}
	return binary.BigEndian.AppendUint16(concat(answer), status), nil
}

// usb is a key behind USB endpoints, in packets of 64 bytes, and asking for more time
// before each answer.
type usb struct {
	key          APDUTransport
	out          [][]byte
	emptyPackets int // how often an answer filled its last packet, and an empty one followed
}

func (u *usb) Write(message []byte) error {
	if len(message) != 10+int(binary.LittleEndian.Uint32(message[1:])) {
		panic("wrong length")
	}
	sequence := message[6]
	var body []byte
	switch message[0] {
	case 0x62:
		body = []byte{0x3b, 0xfd}
	case 0x6f:
		var err error
		if body, err = u.key.Transmit(message[10:]); err != nil {
			return err
		}
	default:
		panic("unexpected CCID message")
	}
	u.out = append(u.out, []byte{0x80, 0, 0, 0, 0, 0, sequence, 0x80, 1, 0})
	answer := binary.LittleEndian.AppendUint32([]byte{0x80}, uint32(len(body)))
	answer = concat(answer, []byte{0, sequence, 0, 0, 0}, body)
	full := len(answer)%64 == 0
	for len(answer) > 0 {
		n := min(64, len(answer))
		u.out = append(u.out, concat(answer[:n]))
		answer = answer[n:]
	}
	if full {
		u.emptyPackets++
		u.out = append(u.out, nil)
	}
	return nil
}

func (u *usb) Read() ([]byte, error) {
	first := u.out[0]
	u.out = u.out[1:]
	return first, nil
}
