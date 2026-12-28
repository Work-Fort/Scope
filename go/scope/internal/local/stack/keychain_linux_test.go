// SPDX-License-Identifier: Apache-2.0

package stack

import (
	"bufio"
	"encoding/binary"
	"fmt"
	"maps"
	"net"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/godbus/dbus/v5"
)

// fakeSecrets is a session bus with nothing but a Secret Service on it.
type fakeSecrets struct {
	mu      sync.Mutex
	items   map[dbus.ObjectPath]*fakeItem
	next    int
	locked  bool
	dismiss bool // the user closes the unlock dialog
	prompts int
}

type fakeItem struct {
	attrs  map[string]string
	secret secret
}

func startSecrets(t *testing.T) *fakeSecrets {
	t.Helper()
	path := filepath.Join(t.TempDir(), "bus")
	l, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	t.Setenv("DBUS_SESSION_BUS_ADDRESS", "unix:path="+path)
	f := &fakeSecrets{items: map[dbus.ObjectPath]*fakeItem{}}
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go f.serve(c)
		}
	}()
	return f
}

// with changes or reads what the bus's own goroutines use too.
func (f *fakeSecrets) with(do func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	do()
}

func (f *fakeSecrets) serve(c net.Conn) {
	defer c.Close()
	r := bufio.NewReader(c)
	_, _ = r.ReadByte() // the protocol starts with a zero
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			return
		}
		switch line = strings.TrimSpace(line); {
		case line == "AUTH":
			fmt.Fprint(c, "REJECTED EXTERNAL\r\n")
		case strings.HasPrefix(line, "AUTH EXTERNAL"):
			fmt.Fprint(c, "OK 0123456789abcdef0123456789abcdef\r\n")
		case line == "BEGIN":
			f.messages(c, r)
			return
		default:
			fmt.Fprint(c, "ERROR\r\n")
		}
	}
}

func (f *fakeSecrets) messages(c net.Conn, r *bufio.Reader) {
	serial := uint32(0)
	send := func(m *dbus.Message, body []any) {
		serial++
		if len(body) > 0 {
			m.Body = body
			m.Headers[dbus.FieldSignature] = dbus.MakeVariant(dbus.SignatureOf(body...))
		}
		// The library lets only itself set the serial, at byte 8 of the message.
		var b strings.Builder
		if err := m.EncodeTo(&b, binary.LittleEndian); err != nil {
			panic(err)
		}
		raw := []byte(b.String())
		binary.LittleEndian.PutUint32(raw[8:], serial)
		_, _ = c.Write(raw)
	}
	for {
		m, err := dbus.DecodeMessage(r)
		if err != nil {
			return
		}
		body, prompted := f.answer(m)
		reply := &dbus.Message{Type: dbus.TypeMethodReply, Headers: map[dbus.HeaderField]dbus.Variant{
			dbus.FieldReplySerial: dbus.MakeVariant(m.Serial()),
		}}
		if body == nil {
			reply.Type = dbus.TypeError
			reply.Headers[dbus.FieldErrorName] = dbus.MakeVariant("org.freedesktop.DBus.Error.Failed")
		}
		send(reply, body)
		if prompted {
			var dismissed bool
			f.with(func() { dismissed = f.dismiss })
			send(&dbus.Message{Type: dbus.TypeSignal, Headers: map[dbus.HeaderField]dbus.Variant{
				dbus.FieldPath:      m.Headers[dbus.FieldPath],
				dbus.FieldInterface: dbus.MakeVariant(secretsPrompt),
				dbus.FieldMember:    dbus.MakeVariant("Completed"),
			}}, []any{dismissed, dbus.MakeVariant("")})
		}
	}
}

// answer is nil for an error.
func (f *fakeSecrets) answer(m *dbus.Message) (body []any, prompted bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	path := m.Headers[dbus.FieldPath].Value().(dbus.ObjectPath)
	none := dbus.ObjectPath("/")
	switch member := m.Headers[dbus.FieldMember].Value().(string); member {
	case "Hello":
		return []any{":1.1"}, false
	case "AddMatch":
		return []any{}, false
	case "OpenSession":
		return []any{dbus.MakeVariant(""), dbus.ObjectPath("/session")}, false
	case "ReadAlias":
		return []any{dbus.ObjectPath("/login")}, false
	case "SearchItems":
		want, hits := m.Body[0].(map[string]string), []dbus.ObjectPath{}
		for p, i := range f.items {
			all := true
			for k, v := range want {
				all = all && i.attrs[k] == v
			}
			if all {
				hits = append(hits, p)
			}
		}
		if f.locked {
			return []any{[]dbus.ObjectPath{}, hits}, false
		}
		return []any{hits, []dbus.ObjectPath{}}, false
	case "Unlock":
		if f.locked {
			return []any{[]dbus.ObjectPath{}, dbus.ObjectPath("/prompt")}, false
		}
		return []any{m.Body[0], none}, false
	case "Prompt":
		f.prompts++
		f.locked = f.dismiss
		return []any{}, true
	case "CreateItem", "SetSecret":
		i := f.items[path]
		at := 0
		if member == "CreateItem" {
			f.next++
			path, at = dbus.ObjectPath(fmt.Sprintf("/login/%d", f.next)), 1
			i = &fakeItem{attrs: m.Body[0].(map[string]dbus.Variant)[secretsItem+".Attributes"].Value().(map[string]string)}
			f.items[path] = i
		}
		if f.locked || dbus.Store(m.Body[at:at+1], &i.secret) != nil {
			return nil, false
		}
		if member == "CreateItem" {
			return []any{path, none}, false
		}
		return []any{}, false
	case "GetSecret":
		if f.locked {
			return nil, false
		}
		return []any{f.items[path].secret}, false
	case "Delete":
		delete(f.items, path)
		return []any{none}, false
	}
	return nil, false
}

func TestSecretServiceItemsAreThoseOfTheRustApp(t *testing.T) {
	f := startSecrets(t)
	var kc OSKeychain
	if v, ok, err := kc.Get("k"); v != "" || ok || err != nil {
		t.Fatal(v, ok, err)
	}
	if err := kc.Set("k", "one"); err != nil {
		t.Fatal(err)
	}
	var i fakeItem
	f.with(func() { i = *f.items["/login/1"] })
	want := map[string]string{"service": "dev.workfort.local", "username": "k", "target": "default", "application": "rust-keyring"}
	if !maps.Equal(i.attrs, want) || i.secret.ContentType != "text/plain" || i.secret.Session != "/session" {
		t.Error(i)
	}
	// A change keeps the item.
	if err := kc.Set("k", "two"); err != nil {
		t.Fatal(err)
	}
	if v, ok, err := kc.Get("k"); v != "two" || !ok || err != nil {
		t.Error(v, ok, err)
	}
	f.with(func() {
		if len(f.items) != 1 {
			t.Error(f.items)
		}
	})
	if err := kc.Delete("k"); err != nil {
		t.Fatal(err)
	}
	if err := kc.Delete("k"); err != nil {
		t.Error("deleting nothing:", err)
	}
	if _, ok, err := kc.Get("k"); ok || err != nil {
		t.Error(ok, err)
	}
}

func TestALockedKeychainAsksTheUser(t *testing.T) {
	f := startSecrets(t)
	var kc OSKeychain
	if err := kc.Set("k", "v"); err != nil {
		t.Fatal(err)
	}
	f.with(func() { f.locked, f.dismiss = true, true })
	if _, _, err := kc.Get("k"); err == nil || !strings.Contains(err.Error(), "stayed locked") {
		t.Error(err)
	}
	f.with(func() { f.dismiss = false })
	if v, ok, err := kc.Get("k"); v != "v" || !ok || err != nil {
		t.Error(v, ok, err)
	}
	f.with(func() { f.locked = true })
	if err := kc.Set("other", "v"); err != nil {
		t.Error(err)
	}
	f.with(func() {
		if f.prompts != 3 {
			t.Error("prompts:", f.prompts)
		}
	})
}

func TestNoKeychainWithoutABus(t *testing.T) {
	t.Setenv("DBUS_SESSION_BUS_ADDRESS", "unix:path="+filepath.Join(t.TempDir(), "none"))
	if _, _, err := (OSKeychain{}).Get("k"); err == nil {
		t.Error("no error")
	}
	s := OSSecrets(t.TempDir())
	if err := s.Set("k", "v"); err != nil {
		t.Fatal(err)
	}
	if v, ok, err := s.Get("k"); v != "v" || !ok || err != nil {
		t.Error(v, ok, err)
	}
}
