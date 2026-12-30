// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
)

// A frame is a big-endian uint32 length and that many bytes. It doesn't depend on
// how the tunnel below cuts the stream into chunks.
const frameHeader = 4

var (
	ErrFrameTooLarge = errors.New("frame is larger than the limit")
	ErrEmptyFrame    = errors.New("frame is empty")
)

// ReadFrame reads one frame. It checks the length against limit before it
// allocates anything. io.EOF means that the stream ended between two frames.
func ReadFrame(r io.Reader, limit uint32) ([]byte, error) {
	var header [frameHeader]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		return nil, err
	}
	size := binary.BigEndian.Uint32(header[:])
	switch {
	case size == 0:
		return nil, ErrEmptyFrame
	case size > limit:
		return nil, fmt.Errorf("%w: %d bytes, at most %d", ErrFrameTooLarge, size, limit)
	}
	payload := make([]byte, size)
	if _, err := io.ReadFull(r, payload); err != nil {
		if errors.Is(err, io.EOF) {
			err = io.ErrUnexpectedEOF
		}
		return nil, err
	}
	return payload, nil
}

// WriteFrame writes payload as one frame, with one Write.
func WriteFrame(w io.Writer, payload []byte, limit uint32) error {
	switch {
	case len(payload) == 0:
		return ErrEmptyFrame
	case uint64(len(payload)) > uint64(limit):
		return fmt.Errorf("%w: %d bytes, at most %d", ErrFrameTooLarge, len(payload), limit)
	}
	frame := binary.BigEndian.AppendUint32(make([]byte, 0, frameHeader+len(payload)), uint32(len(payload)))
	_, err := w.Write(append(frame, payload...))
	return err
}
