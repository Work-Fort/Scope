// SPDX-License-Identifier: Apache-2.0

package nativemessaging

import (
	"bytes"
	"errors"
	"io"
	"net"
	"strings"
	"testing"
)

func TestStartedByBrowser(t *testing.T) {
	const origin = "chrome-extension://abcdefghijklmnopabcdefghijklmnop/"
	for _, x := range []struct {
		args []string
		want bool
	}{
		{[]string{origin}, true},
		{[]string{origin, "--parent-window=0"}, true},
		{nil, false},
		{[]string{"-background"}, false},
		{[]string{"-background", origin}, false},
		{[]string{"https://shop.example"}, false},
	} {
		if got := StartedByBrowser(x.args); got != x.want {
			t.Errorf("%q: %v", x.args, got)
		}
	}
}

func TestRelay(t *testing.T) {
	type relay struct {
		in     *io.PipeWriter
		out    *bytes.Buffer // read it after result
		app    net.Conn
		result chan error
	}
	start := func(t *testing.T) relay {
		stdin, in := io.Pipe()
		app, host := net.Pipe()
		t.Cleanup(func() { in.Close(); app.Close() })
		r := relay{in, &bytes.Buffer{}, app, make(chan error, 1)}
		go func() { r.result <- Relay(stdin, r.out, host) }()
		return r
	}
	t.Run("the browser ends it", func(t *testing.T) {
		r := start(t)
		// Longer than what may go the other way.
		message := `"` + strings.Repeat("x", MaxToExtension) + `"`
		go r.in.Write(frameOf(message))
		if got, err := ReadFrame(r.app, MaxFromExtension); err != nil || string(got) != message {
			t.Fatalf("%d bytes, %v", len(got), err)
		}
		r.in.Close()
		if err := next(t, r.result, "end"); err != nil || r.out.Len() != 0 {
			t.Error(err, r.out)
		}
		if _, err := r.app.Read(make([]byte, 1)); err != io.EOF {
			t.Error("the app still has a connection:", err)
		}
	})
	t.Run("the app ends it", func(t *testing.T) {
		r := start(t)
		r.app.Write(frameOf(`{"a":1}`))
		r.app.Write(frameOf(`{"b":2}`))
		r.app.Close()
		err := next(t, r.result, "end")
		if want := string(frameOf(`{"a":1}`)) + string(frameOf(`{"b":2}`)); err != nil || r.out.String() != want {
			t.Errorf("%q %v", r.out, err)
		}
	})
	t.Run("only whole messages go out", func(t *testing.T) {
		r := start(t)
		r.app.Write(frameOf(`{"a":1}`)[:6])
		r.app.Close()
		if err := next(t, r.result, "end"); !errors.Is(err, io.ErrUnexpectedEOF) || r.out.Len() != 0 {
			t.Errorf("%q %v", r.out, err)
		}
	})
	t.Run("nothing too long goes out", func(t *testing.T) {
		r := start(t)
		go r.app.Write(frameOf(strings.Repeat("x", MaxToExtension+1)))
		if err := next(t, r.result, "end"); !errors.Is(err, ErrFrameTooLarge) || r.out.Len() != 0 {
			t.Errorf("%q %v", r.out, err)
		}
	})
}
