// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"context"
	"io"
	"sync"

	"github.com/Work-Fort/Scope/go/scope/internal/devicebridge"
)

// streamLink joins a stream of the device bridge and a session that speaks a protocol of
// its own over it, such as RFC 2217.
type streamLink struct {
	in       chan []byte
	events   chan devicebridge.LinkEvent
	released chan struct{}
	// cut: our side ended the link. done: the session takes and sends nothing more.
	cut, done         chan struct{}
	cutOnce, doneOnce sync.Once
	rest              []byte // of the last chunk from in; only Read uses it
}

// newStreamLink runs serve, which must close its connection and return soon after its
// context ends. last is the link's last event, by what serve returned.
func newStreamLink(serve func(context.Context, io.ReadWriteCloser) error, last func(error) devicebridge.LinkEvent) *streamLink {
	l := &streamLink{
		in: make(chan []byte), events: make(chan devicebridge.LinkEvent, 64), released: make(chan struct{}),
		cut: make(chan struct{}), done: make(chan struct{}),
	}
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		<-l.cut
		cancel()
	}()
	go func() {
		err := serve(ctx, linkConn{l})
		// Whatever the session used is free again.
		close(l.released)
		select {
		case l.events <- last(err):
		case <-l.cut:
		}
		close(l.events)
		l.Close()
	}()
	return l
}

func (l *streamLink) Events() <-chan devicebridge.LinkEvent { return l.events }
func (l *streamLink) Released() <-chan struct{}             { return l.released }
func (l *streamLink) Close()                                { l.cutOnce.Do(func() { close(l.cut) }) }

func (l *streamLink) Write(ctx context.Context, p []byte) bool {
	select {
	case <-l.cut:
		return false
	case <-l.done:
		return false
	default:
	}
	select {
	case l.in <- p:
		return true
	case <-l.cut:
	case <-l.done:
	case <-ctx.Done():
	}
	return false
}

// linkConn is the link as the session sees it.
type linkConn struct{ l *streamLink }

func (s linkConn) Read(p []byte) (int, error) {
	l := s.l
	for len(l.rest) == 0 {
		select {
		case l.rest = <-l.in:
		case <-l.cut:
			return 0, io.EOF
		case <-l.done:
			return 0, io.EOF
		}
	}
	n := copy(p, l.rest)
	l.rest = l.rest[n:]
	return n, nil
}

func (s linkConn) Write(p []byte) (int, error) {
	select {
	case s.l.events <- devicebridge.LinkEvent{Data: append([]byte(nil), p...)}:
		return len(p), nil
	case <-s.l.cut:
	case <-s.l.done:
	}
	return 0, io.ErrClosedPipe
}

func (s linkConn) Close() error {
	s.l.doneOnce.Do(func() { close(s.l.done) })
	return nil
}
