// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"context"
	"errors"
	"io"
	"runtime"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/Work-Fort/Scope/go/scope/internal/devicebridge"
	"github.com/Work-Fort/Scope/go/scope/internal/serialbridge"
)

// serialPorts are this computer's serial ports as the device bridge needs them: each
// stream is an RFC 2217 session.
type serialPorts struct {
	system serialSystem

	mu   sync.Mutex
	held map[string]*portHolder // by local ID
}

// serialSystem is serialbridge.System, or a fake in tests.
type serialSystem interface {
	List() ([]serialbridge.PortInfo, error)
	Open(ctx context.Context, id string, cfg serialbridge.Config) (serialbridge.Port, error)
	HeldByOther(id string) (by serialbridge.Holder, held bool)
}

func newSerialPorts(s serialSystem) *serialPorts {
	return &serialPorts{system: s, held: map[string]*portHolder{}}
}

// maxLabel is what Nexus takes, in bytes.
const maxLabel = 256

func (s *serialPorts) List() ([]devicebridge.LocalDevice, error) {
	ports, err := s.system.List()
	if err != nil {
		return nil, err
	}
	out := make([]devicebridge.LocalDevice, 0, len(ports))
	attached := map[string]bool{}
	for _, p := range ports {
		// Boards of one model have the same label, so the port's name goes with it.
		name := " (" + p.Name + ")"
		label := p.Name
		if utf8.ValidString(p.Label) && p.Label != "" && len(p.Label)+len(name) <= maxLabel {
			label = p.Label + name
		}
		// Not p.PhysicalPortID: that is for an owner who chose the socket.
		d := devicebridge.LocalDevice{
			LocalID: devicebridge.SerialLocalID(p.ID), Kind: devicebridge.SerialKind, Serial: p.ID, Label: label, SessionOnly: !p.Persistable,
		}
		attached[d.LocalID] = true
		out = append(out, d)
	}
	s.mu.Lock()
	for id := range s.held {
		if !attached[id] {
			delete(s.held, id)
		}
	}
	s.mu.Unlock()
	return out, nil
}

// portID undoes SerialLocalID.
func portID(localID string) string { return localID[len(devicebridge.SerialLocalID("")):] }

// bridgeError is err in the words of the device bridge.
func bridgeError(err error) error {
	var held *serialbridge.HeldError
	switch {
	case errors.As(err, &held):
		return devicebridge.HeldBy(devicebridge.Holder(held.By))
	case errors.Is(err, serialbridge.ErrHeld):
		return devicebridge.ErrHeld
	case errors.Is(err, serialbridge.ErrInUse):
		return devicebridge.ErrInUse
	case errors.Is(err, serialbridge.ErrNotAttached):
		return devicebridge.ErrNotAttached
	}
	return err
}

func (s *serialPorts) Open(ctx context.Context, localID string) (devicebridge.Link, error) {
	port, err := s.system.Open(ctx, portID(localID), serialbridge.Config{})
	if err != nil {
		return nil, bridgeError(err)
	}
	return newSerialLink(port), nil
}

// holderCheck is how often a port's holder is looked for. That reads the open files of
// every program, and the bridge asks once a second.
const holderCheck = 10 * time.Second

type portHolder struct {
	by      serialbridge.Holder
	held    bool
	was     bool // held the time before
	asked   time.Time
	looking bool
}

// HeldByOther tells what the last look found, and looks again at times. Programs of other
// users can't be seen, so finding none only means something after there was one.
func (s *serialPorts) HeldByOther(localID string) (by devicebridge.Holder, held, known bool) {
	if runtime.GOOS != "linux" {
		return by, false, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	h := s.held[localID]
	if h == nil {
		h = &portHolder{}
		s.held[localID] = h
	}
	if !h.looking && time.Since(h.asked) >= holderCheck {
		h.looking = true
		go func() {
			by, held := s.system.HeldByOther(portID(localID))
			s.mu.Lock()
			defer s.mu.Unlock()
			h.was = h.held
			h.by, h.held, h.looking, h.asked = by, held, false, time.Now()
		}()
	}
	return devicebridge.Holder(h.by), h.held, h.held || h.was
}

// newSerialLink makes a stream of the device bridge an RFC 2217 session.
func newSerialLink(port serialbridge.Port) *streamLink {
	return newStreamLink(func(ctx context.Context, conn io.ReadWriteCloser) error {
		return serialbridge.Serve(ctx, conn, port)
	}, func(err error) devicebridge.LinkEvent {
		switch {
		case errors.Is(err, serialbridge.ErrNotAttached):
			return devicebridge.LinkEvent{Closed: devicebridge.Unplugged, Error: err.Error()}
		case err != nil:
			return devicebridge.LinkEvent{Closed: devicebridge.Failed, Error: err.Error()}
		}
		return devicebridge.LinkEvent{Closed: devicebridge.EOF}
	})
}
