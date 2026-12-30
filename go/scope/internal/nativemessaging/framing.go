// SPDX-License-Identifier: Apache-2.0

// Package nativemessaging is the desktop app's side of the Chrome co-pilot, over
// Chrome's Native Messaging: frames (framing.go), messages (protocol.go), one
// connection with its share and sessions (bridge.go), and the manifest by which the
// browsers find the host (manifest.go). extensions/chrome/PROTOCOL.md has the rules.
//
// The browser starts the host and talks to it over stdin and stdout. Nothing here
// listens on a port, and nothing but frames may go to stdout: log to stderr or a file,
// and never what a message says.
package nativemessaging

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"sync"
)

const (
	// MaxToExtension is the longest message that Chrome takes from a host, in bytes of
	// JSON. It closes the connection for a longer one.
	MaxToExtension = 1 << 20
	// MaxFromExtension is the longest message that the host takes, in bytes of JSON.
	// The longest is an answer of 1 MiB in Protobuf (MaxResponse), of which JSON can
	// make six times as much by escaping.
	MaxFromExtension = 8 << 20
)

var (
	// ErrFrameTooLarge is a message over the limit. On the way out nothing of it was sent.
	ErrFrameTooLarge = errors.New("native message is too long")
	// ErrEmptyFrame is a message without content.
	ErrEmptyFrame = errors.New("native message is empty")
)

// ReadFrame reads one message of at most limit bytes. It checks the length before it
// allocates or reads anything for the message. The error is io.EOF only between two
// messages.
func ReadFrame(r io.Reader, limit int) ([]byte, error) {
	var head [4]byte
	if _, err := io.ReadFull(r, head[:]); err != nil {
		return nil, err
	}
	n := binary.NativeEndian.Uint32(head[:])
	if n == 0 {
		return nil, ErrEmptyFrame
	}
	if uint64(n) > uint64(max(limit, 0)) {
		return nil, fmt.Errorf("%w: %d bytes, at most %d", ErrFrameTooLarge, n, limit)
	}
	payload := make([]byte, n)
	if _, err := io.ReadFull(r, payload); err != nil {
		if err == io.EOF {
			err = io.ErrUnexpectedEOF
		}
		return nil, err
	}
	return payload, nil
}

// FrameWriter writes messages to the extension, whole and one after the other. It must
// be the only writer of the stream below it.
type FrameWriter struct {
	mu     sync.Mutex
	w      io.Writer
	broken error
}

func NewFrameWriter(w io.Writer) *FrameWriter { return &FrameWriter{w: w} }

// Write sends one message of JSON. ErrEmptyFrame and ErrFrameTooLarge leave the stream
// as it was. After any other error a part of a frame may have been sent, so every later
// write fails with that error too.
func (f *FrameWriter) Write(payload []byte) error {
	if len(payload) == 0 {
		return ErrEmptyFrame
	}
	if len(payload) > MaxToExtension {
		return fmt.Errorf("%w: %d bytes, at most %d", ErrFrameTooLarge, len(payload), MaxToExtension)
	}
	frame := make([]byte, 4, 4+len(payload))
	binary.NativeEndian.PutUint32(frame, uint32(len(payload)))
	frame = append(frame, payload...)

	f.mu.Lock()
	defer f.mu.Unlock()
	if f.broken != nil {
		return f.broken
	}
	n, err := f.w.Write(frame)
	if err == nil && n < len(frame) {
		err = io.ErrShortWrite
	}
	f.broken = err
	return err
}
