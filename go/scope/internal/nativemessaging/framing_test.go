// SPDX-License-Identifier: Apache-2.0

package nativemessaging

import (
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"strings"
	"testing"
	"testing/iotest"
)

func frameOf(payload string) []byte {
	return append(binary.NativeEndian.AppendUint32(nil, uint32(len(payload))), payload...)
}

func TestReadFrameSplitAndCoalesced(t *testing.T) {
	stream := append(frameOf(`{"a":1}`), frameOf(`{"b":"ü"}`)...)
	for name, r := range map[string]io.Reader{
		"coalesced":   bytes.NewReader(stream),
		"byte by one": iotest.OneByteReader(bytes.NewReader(stream)),
		"halves":      iotest.HalfReader(bytes.NewReader(stream)),
		"EOF at once": iotest.DataErrReader(bytes.NewReader(stream)),
	} {
		for _, want := range []string{`{"a":1}`, `{"b":"ü"}`} {
			if got, err := ReadFrame(r, 100); err != nil || string(got) != want {
				t.Errorf("%s: %q, %v; want %q", name, got, err, want)
			}
		}
		if _, err := ReadFrame(r, 100); err != io.EOF {
			t.Errorf("%s: %v at the end", name, err)
		}
	}
}

func TestReadFrameLimits(t *testing.T) {
	if got, err := ReadFrame(bytes.NewReader(frameOf("12345")), 5); err != nil || string(got) != "12345" {
		t.Errorf("at the limit: %q, %v", got, err)
	}
	for _, x := range []struct {
		name   string
		stream []byte
		want   error
	}{
		{"empty", frameOf(""), ErrEmptyFrame},
		{"one over", frameOf("123456"), ErrFrameTooLarge},
		{"cut in the length", []byte{1, 0}, io.ErrUnexpectedEOF},
		{"cut after the length", frameOf("12345")[:4], io.ErrUnexpectedEOF},
		{"cut in the message", frameOf("12345")[:7], io.ErrUnexpectedEOF},
	} {
		if _, err := ReadFrame(bytes.NewReader(x.stream), 5); !errors.Is(err, x.want) {
			t.Errorf("%s: %v, want %v", x.name, err, x.want)
		}
	}
}

func TestReadFrameRefusesBeforeItAllocates(t *testing.T) {
	head := binary.NativeEndian.AppendUint32(nil, 1<<32-1)
	r := bytes.NewReader(append(head, "rest"...))
	if _, err := ReadFrame(r, MaxFromExtension); !errors.Is(err, ErrFrameTooLarge) {
		t.Fatal(err)
	}
	if r.Len() != len("rest") {
		t.Error("it read of the message")
	}
	size := testing.Benchmark(func(b *testing.B) {
		for b.Loop() {
			ReadFrame(bytes.NewReader(head), MaxFromExtension)
		}
	}).AllocedBytesPerOp()
	if size > 4096 {
		t.Errorf("it allocated %d bytes", size)
	}
}

func TestFrameWriter(t *testing.T) {
	var out bytes.Buffer
	w := NewFrameWriter(&out)
	most := []byte(strings.Repeat("x", MaxToExtension))
	if err := w.Write(append(most, 'x')); !errors.Is(err, ErrFrameTooLarge) {
		t.Errorf("over 1 MiB: %v", err)
	}
	if err := w.Write(nil); !errors.Is(err, ErrEmptyFrame) {
		t.Errorf("empty: %v", err)
	}
	if out.Len() != 0 {
		t.Fatalf("%d bytes of refused messages", out.Len())
	}
	if err := w.Write(most); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(out.Bytes(), frameOf(string(most))) {
		t.Error("not the frame alone")
	}
}

type shortWriter struct{ writes int }

func (s *shortWriter) Write(b []byte) (int, error) { s.writes++; return len(b) - 1, nil }

func TestFrameWriterStopsAfterHalfAFrame(t *testing.T) {
	short := &shortWriter{}
	w := NewFrameWriter(short)
	for range 2 {
		if err := w.Write([]byte("{}")); !errors.Is(err, io.ErrShortWrite) {
			t.Error(err)
		}
	}
	if short.writes != 1 {
		t.Errorf("%d writes", short.writes)
	}
}
