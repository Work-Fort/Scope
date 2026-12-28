// SPDX-License-Identifier: Apache-2.0

package hardwarekey

import "encoding/binary"

const (
	ccidPowerOn    = 0x62
	ccidTransfer   = 0x6f
	ccidAnswer     = 0x80
	ccidHeader     = 10
	ccidMaxMessage = 4096
	// Time extensions while the key waits for a touch, before giving up.
	ccidMaxExtensions = 600
)

// BulkPipe is the two bulk endpoints of the CCID interface.
type BulkPipe interface {
	Write([]byte) error
	// Read is one transfer, of at most a packet or a whole message. The caller
	// overwrites it.
	Read() ([]byte, error)
}

// CCID sends smart card commands over raw USB, for Android, which has no PC/SC.
type CCID struct {
	pipe     BulkPipe
	sequence byte
}

// OpenCCID powers the card on.
func OpenCCID(pipe BulkPipe) (*CCID, error) {
	c := &CCID{pipe: pipe}
	if _, err := c.message(ccidPowerOn, nil); err != nil {
		return nil, err
	}
	return c, nil
}

func (c *CCID) Transmit(apdu []byte) ([]byte, error) { return c.message(ccidTransfer, apdu) }

func (c *CCID) message(kind byte, data []byte) ([]byte, error) {
	sequence := c.sequence
	c.sequence++
	message := append(make([]byte, 0, ccidHeader+len(data)), kind)
	message = binary.LittleEndian.AppendUint32(message, uint32(len(data)))
	message = append(append(message, 0, sequence, 0, 0, 0), data...)
	err := c.pipe.Write(message)
	clear(message)
	if err != nil {
		return nil, err
	}
	for range ccidMaxExtensions {
		status, code, body, err := c.answer(sequence)
		if err != nil {
			return nil, err
		}
		switch {
		case status>>6 == 0:
			return body, nil
		case status>>6 == 2: // "time extension": the key is waiting for a touch
			continue
		case status&0x03 == 2:
			return nil, ErrRemoved
		}
		return nil, Device(uint16(code))
	}
	return nil, ErrTouchTimeout
}

func (c *CCID) answer(sequence byte) (status, code byte, body []byte, err error) {
	first, err := c.pipe.Read()
	if err == nil && len(first) == 0 {
		// Ends an earlier answer that filled its last packet.
		first, err = c.pipe.Read()
	}
	if err != nil {
		return 0, 0, nil, err
	}
	defer clear(first)
	if len(first) < ccidHeader || first[0] != ccidAnswer || first[6] != sequence {
		return 0, 0, nil, errUnreadable
	}
	size := binary.LittleEndian.Uint32(first[1:])
	if size > ccidMaxMessage {
		return 0, 0, nil, errUnreadable
	}
	n := int(size)
	body = append(make([]byte, 0, n), first[ccidHeader:min(len(first), ccidHeader+n)]...)
	for len(body) < n {
		more, err := c.pipe.Read()
		if err == nil && len(more) == 0 {
			err = errUnreadable
		}
		if err != nil {
			clear(body)
			return 0, 0, nil, err
		}
		body = append(body, more[:min(len(more), n-len(body))]...)
		clear(more)
	}
	return first[7], first[8], body, nil
}
