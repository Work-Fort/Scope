// SPDX-License-Identifier: Apache-2.0

//go:build linux

// Package fakebus is a D-Bus session bus with one client, for tests.
package fakebus

import (
	"bufio"
	"encoding/binary"
	"fmt"
	"net"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/godbus/dbus/v5"
)

// Bus answers the client's calls and can call it.
type Bus struct {
	// Answer gives the results of a call to a service; those to the bus itself are
	// answered here.
	answer func(member string, body []any) []any

	replies chan *dbus.Message
	mu      sync.Mutex
	conn    net.Conn
}

// Start makes the bus the session's for this test.
func Start(t *testing.T, answer func(member string, body []any) []any) *Bus {
	t.Helper()
	path := filepath.Join(t.TempDir(), "bus")
	l, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("DBUS_SESSION_BUS_ADDRESS", "unix:path="+path)
	b := &Bus{answer: answer, replies: make(chan *dbus.Message, 16)}
	t.Cleanup(func() { l.Close(); b.Drop() })
	go func() {
		for {
			conn, err := l.Accept()
			if err != nil {
				return
			}
			go b.serve(conn)
		}
	}()
	return b
}

// Drop ends the client's connection.
func (b *Bus) Drop() {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.conn != nil {
		b.conn.Close()
	}
}

func (b *Bus) serve(conn net.Conn) {
	defer conn.Close()
	r := bufio.NewReader(conn)
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			return
		}
		line = strings.Trim(line, "\x00\r\n")
		if line == "BEGIN" {
			break
		}
		answer := "ERROR"
		switch {
		case line == "AUTH":
			answer = "REJECTED EXTERNAL"
		case strings.HasPrefix(line, "AUTH EXTERNAL"):
			answer = "OK 1234deadbeef"
		}
		fmt.Fprintf(conn, "%s\r\n", answer)
	}
	b.mu.Lock()
	b.conn = conn
	b.mu.Unlock()
	for {
		m, err := dbus.DecodeMessage(r)
		if err != nil {
			return
		}
		if m.Type == dbus.TypeMethodReply || m.Type == dbus.TypeError {
			b.replies <- m
		}
		if m.Type != dbus.TypeMethodCall {
			continue
		}
		member, _ := m.Headers[dbus.FieldMember].Value().(string)
		var body []any
		switch member {
		case "Hello":
			body = []any{":1.1"}
		case "RequestName":
			body = []any{uint32(1)}
		case "AddMatch", "RemoveMatch":
		default:
			body = b.answer(member, m.Body)
		}
		b.send(dbus.TypeMethodReply, map[dbus.HeaderField]dbus.Variant{
			dbus.FieldReplySerial: dbus.MakeVariant(m.Serial()),
			dbus.FieldSender:      dbus.MakeVariant("org.freedesktop.DBus"),
		}, body)
	}
}

func (b *Bus) send(kind dbus.Type, headers map[dbus.HeaderField]dbus.Variant, body []any) {
	if len(body) > 0 {
		headers[dbus.FieldSignature] = dbus.MakeVariant(dbus.SignatureOf(body...))
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	(&dbus.Message{Type: kind, Headers: headers, Body: body}).EncodeTo(b.conn, binary.LittleEndian)
}

func headers(path, iface, member string) map[dbus.HeaderField]dbus.Variant {
	return map[dbus.HeaderField]dbus.Variant{
		dbus.FieldPath:      dbus.MakeVariant(dbus.ObjectPath(path)),
		dbus.FieldInterface: dbus.MakeVariant(iface),
		dbus.FieldMember:    dbus.MakeVariant(member),
		dbus.FieldSender:    dbus.MakeVariant(":1.2"),
	}
}

// Signal sends one to the client.
func (b *Bus) Signal(path, iface, member string, body ...any) {
	b.send(dbus.TypeSignal, headers(path, iface, member), body)
}

// Call calls a method of the client and gives the results.
func (b *Bus) Call(path, iface, member string, body ...any) []any {
	h := headers(path, iface, member)
	h[dbus.FieldDestination] = dbus.MakeVariant(":1.1")
	b.send(dbus.TypeMethodCall, h, body)
	return (<-b.replies).Body
}
