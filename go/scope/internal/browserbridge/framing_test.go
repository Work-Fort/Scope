// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"strings"
	"testing"
	"testing/iotest"
)

func TestSplitAndCoalescedFrames(t *testing.T) {
	var b bytes.Buffer
	for _, s := range []string{"one", "second", "3"} {
		if err := WriteFrame(&b, []byte(s), 10); err != nil {
			t.Fatal(err)
		}
	}
	if got := binary.BigEndian.Uint32(b.Bytes()); got != 3 {
		t.Fatalf("the length is not big-endian: %d", got)
	}
	for name, r := range map[string]io.Reader{
		"coalesced":     bytes.NewReader(b.Bytes()),
		"byte by byte":  iotest.OneByteReader(bytes.NewReader(b.Bytes())),
		"half by half":  iotest.HalfReader(bytes.NewReader(b.Bytes())),
		"data with EOF": iotest.DataErrReader(bytes.NewReader(b.Bytes())),
	} {
		for _, want := range []string{"one", "second", "3"} {
			if got, err := ReadFrame(r, 10); err != nil || string(got) != want {
				t.Fatalf("%s: %q, %v; want %q", name, got, err, want)
			}
		}
		if _, err := ReadFrame(r, 10); err != io.EOF {
			t.Fatalf("%s: %v at the end, want io.EOF", name, err)
		}
	}
}

func TestBrokenFrames(t *testing.T) {
	for _, tc := range []struct {
		name, in string
		want     error
	}{
		{"cut header", "\x00\x00", io.ErrUnexpectedEOF},
		{"no payload", "\x00\x00\x00\x03", io.ErrUnexpectedEOF},
		{"cut payload", "\x00\x00\x00\x03ab", io.ErrUnexpectedEOF},
		{"empty", "\x00\x00\x00\x00", ErrEmptyFrame},
		{"one too many", "\x00\x00\x00\x05abcde", ErrFrameTooLarge},
	} {
		if _, err := ReadFrame(strings.NewReader(tc.in), 4); !errors.Is(err, tc.want) {
			t.Errorf("%s: %v, want %v", tc.name, err, tc.want)
		}
	}
	if err := WriteFrame(io.Discard, make([]byte, 5), 4); !errors.Is(err, ErrFrameTooLarge) {
		t.Error("wrote a frame that is too large:", err)
	}
	if err := WriteFrame(io.Discard, nil, 4); !errors.Is(err, ErrEmptyFrame) {
		t.Error("wrote an empty frame:", err)
	}
}

func TestOversizedLengthIsRefusedBeforeAllocation(t *testing.T) {
	header := []byte{0xff, 0xff, 0xff, 0xff}
	result := testing.Benchmark(func(b *testing.B) {
		b.ReportAllocs()
		for range b.N {
			if _, err := ReadFrame(bytes.NewReader(header), MaxRequestBytes); !errors.Is(err, ErrFrameTooLarge) {
				b.Fatal(err)
			}
		}
	})
	if n := result.AllocedBytesPerOp(); n > 1024 {
		t.Errorf("allocated %d bytes for a frame of 4 GiB that it refuses", n)
	}
	// Nothing after the header is read either.
	r := strings.NewReader("\xff\xff\xff\xffrest")
	_, _ = ReadFrame(r, MaxRequestBytes)
	if r.Len() != 4 {
		t.Errorf("%d bytes left, want 4", r.Len())
	}
}
