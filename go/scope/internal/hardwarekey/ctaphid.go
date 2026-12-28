// SPDX-License-Identifier: Apache-2.0

package hardwarekey

import (
	"bytes"
	"crypto/rand"
	"encoding/binary"
	"time"
)

// ReportSize is the size of a FIDO key's HID reports.
const ReportSize = 64

// Report is one HID report, without a report number.
type Report = [ReportSize]byte

const (
	hidBroadcast  = 0xffff_ffff
	hidInit       = 0x86
	hidCBOR       = 0x90
	hidCancel     = 0x91
	hidKeepalive  = 0xbb
	hidError      = 0xbf
	hidMaxMessage = 7609
	// How long the key may stay silent, and how long it may wait for a touch.
	hidSilence = 3 * time.Second
	hidTouch   = 60 * time.Second
)

// HIDReports is the interrupt endpoints of the FIDO interface.
type HIDReports interface {
	Write(*Report) error
	// Read gets the next report, or false if none came within about 100 ms.
	Read(*Report) (bool, error)
}

// CTAPHID is CTAP2 over USB HID: 64-byte reports on a channel of our own.
type CTAPHID struct {
	reports HIDReports
	channel uint32
}

func OpenCTAPHID(reports HIDReports) (*CTAPHID, error) {
	h := &CTAPHID{reports, hidBroadcast}
	nonce := make([]byte, 8)
	rand.Read(nonce) // never fails
	if err := h.send(hidInit, nonce); err != nil {
		return nil, err
	}
	end := time.Now().Add(hidSilence)
	for {
		answer, err := h.receive(hidInit, &Cancel{}, end)
		if err != nil {
			return nil, err
		}
		// Another program may be opening a channel at the same time.
		if len(answer) >= 17 && bytes.Equal(answer[:8], nonce) {
			if answer[16]&0x04 == 0 {
				return nil, Unsupported("a key without FIDO2")
			}
			h.channel = binary.BigEndian.Uint32(answer[8:])
			return h, nil
		}
	}
}

func (h *CTAPHID) Exchange(request []byte, cancel *Cancel) ([]byte, error) {
	if err := h.send(hidCBOR, request); err != nil {
		return nil, err
	}
	return h.receive(hidCBOR, cancel, time.Now().Add(hidTouch))
}

func (h *CTAPHID) send(command byte, data []byte) error {
	if len(data) > hidMaxMessage {
		return Rejected("the request is too long for the key")
	}
	var report Report
	defer clear(report[:])
	binary.BigEndian.PutUint32(report[:], h.channel)
	report[4] = command
	binary.BigEndian.PutUint16(report[5:], uint16(len(data)))
	n := copy(report[7:], data)
	if err := h.reports.Write(&report); err != nil {
		return err
	}
	for sequence := byte(0); n < len(data); sequence++ {
		clear(report[4:])
		report[4] = sequence
		n += copy(report[5:], data[n:])
		if err := h.reports.Write(&report); err != nil {
			return err
		}
	}
	return nil
}

func (h *CTAPHID) receive(command byte, cancel *Cancel, end time.Time) ([]byte, error) {
	heard := time.Now()
	cancelled, started := false, false
	var message []byte
	var sequence byte
	var report Report
	defer clear(report[:])
	for {
		if cancel.Cancelled() && !cancelled {
			// The key still answers, with "cancelled" or with its result.
			if err := h.send(hidCancel, nil); err != nil {
				return nil, err
			}
			cancelled = true
		}
		now := time.Now()
		if !now.Before(end) {
			if err := h.send(hidCancel, nil); err != nil {
				return nil, err
			}
			return nil, ErrTouchTimeout
		}
		if now.Sub(heard) > hidSilence {
			return nil, errUnreadable
		}
		got, err := h.reports.Read(&report)
		if err != nil {
			return nil, err
		}
		if !got || binary.BigEndian.Uint32(report[:]) != h.channel {
			continue
		}
		heard = now
		part := report[5:]
		switch kind := report[4]; {
		case !started && kind == hidKeepalive:
			continue
		case !started && kind == hidError:
			return nil, Device(uint16(report[7]))
		case !started && kind == command:
			n := int(binary.BigEndian.Uint16(report[5:]))
			if n > hidMaxMessage {
				return nil, errUnreadable
			}
			message, started, part = make([]byte, 0, n), true, report[7:]
		case started && kind == sequence:
			sequence++
		default:
			return nil, errUnreadable
		}
		message = append(message, part[:min(len(part), cap(message)-len(message))]...)
		if len(message) == cap(message) {
			return message, nil
		}
	}
}
