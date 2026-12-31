// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/browserbridge"
	"github.com/Work-Fort/Scope/go/scope/internal/devicebridge"
	"github.com/Work-Fort/Scope/go/scope/internal/nativemessaging"
)

// browsers are this computer's browsers as the device bridge needs them. There are two
// kinds, and a stream of either speaks workfort.scope.v1:
//
//   - An isolated Chrome under a grant of internal/browserbridge. It is a device as long
//     as the grant holds, and an agent that comes back gets the same tab. The serial is
//     the grant's ID, so an allow-list for it lasts.
//   - A tab that the user shares from their own Chrome (sharedtabs.go). It is a device
//     until the share ends. Its serial is never used again, so no allow-list can hold.
//
// The owner's side, which decides what is blocked and approves files, is isolated and
// the methods of tabs. None of it may become a command of the main page: every
// service's interface can call those. The user makes a grant in a window of its own
// (newbrowser.go), decides what is blocked in another (browserrequest.go), and shares files
// in a third (sharefiles.go). The one exception is removeBrowser, as it only takes away.
type browsers struct {
	isolated *browserbridge.Manager // nil when its grants can't be read
	tabs     *sharedTabs
	// changed: what waits for the user (waiting) may be another. Set it with onChange.
	changed func()
}

const (
	grantsFile      = "browser-grants.json"
	generationsFile = "browser-generation"

	// removeBrowser is the main page's command to revoke the grant of an isolated browser.
	removeBrowser = "remove_browser"

	isolatedLabel = "Isolated browser" // and its number
	tabLabel      = "Shared browser tab"

	// attachGrace is how long a stream's open waits to say why no browser starts. It is
	// shorter than the time that the device bridge gives it. A browser may take longer:
	// the hello then comes later.
	attachGrace = 2 * time.Second
	// attachTime is how long a browser may take to start.
	attachTime = 25 * time.Second
)

// newBrowsers starts no browser. lessee names who has a device, for the user.
func newBrowsers(ctx context.Context, data string, launcher browserbridge.Launcher, lessee func(localID string) string) *browsers {
	b := &browsers{tabs: newSharedTabs(filepath.Join(data, generationsFile), lessee), changed: func() {}}
	var err error
	b.isolated, err = browserbridge.New(ctx, browserbridge.Options{
		Launcher: launcher, Storage: browserbridge.GrantFile{Path: filepath.Join(data, grantsFile)},
		// Never the address: it is for the user only.
		OnBlocked: func(grant string, step browserbridge.Blocked) {
			slog.Info("a browser waits for the user's decision", "grant", grant, "kind", step.Kind)
			b.changed()
		},
		OnUnblocked: func(string) { b.changed() },
	})
	if err != nil {
		slog.Warn("no isolated browsers", "error", err)
	}
	return b
}

// serve connects the hosts that the user's browsers start, until ctx ends.
func (b *browsers) serve(ctx context.Context, l net.Listener) {
	defer context.AfterFunc(ctx, func() { l.Close() })()
	var connections sync.WaitGroup
	defer connections.Wait()
	for {
		conn, err := l.Accept()
		if errors.Is(err, net.ErrClosed) {
			return
		}
		if err != nil {
			slog.Warn("a browser was not accepted", "error", err)
			select {
			case <-ctx.Done():
			case <-time.After(100 * time.Millisecond): // e.g. no file descriptors left
			}
			continue
		}
		connections.Go(func() {
			if err := b.tabs.connect(ctx, conn); err != nil && ctx.Err() == nil {
				slog.Warn("the connection to a browser ended", "error", err)
			}
		})
	}
}

// close ends the isolated browsers and deletes their profiles.
func (b *browsers) close() {
	if b.isolated != nil {
		b.isolated.Close()
	}
}

func (b *browsers) List() ([]devicebridge.LocalDevice, error) {
	out := b.tabs.list()
	if b.isolated == nil {
		return out, nil
	}
	for _, g := range b.isolated.Grants.List() {
		if g.Control.Active(time.Now()) {
			d := browserDevice(g.ID, fmt.Sprintf("%s %d", isolatedLabel, g.Number), false)
			d.Browser = &devicebridge.BrowserAccess{Origins: append([]string{}, g.Origins...), AllowAnyOrigin: g.AllowAnyOrigin,
				Term: string(g.Control.Term), ExpiresAt: g.Control.ExpiresAt}
			out = append(out, d)
		}
	}
	return out, nil
}

// remove revokes the grant of an isolated browser and closes it. When that can't be
// saved, the browser is gone until the next start of the app, and the error says so.
func (b *browsers) remove(ctx context.Context, localID string) error {
	id, ok := strings.CutPrefix(localID, devicebridge.BrowserLocalID(""))
	if !ok || b.isolated == nil {
		return browserbridge.ErrNoGrant
	}
	return b.isolated.Revoke(ctx, id)
}

// removeBrowser answers the main page.
func (a *app) removeBrowser(ctx context.Context, _ string, args json.RawMessage) (any, error) {
	var in struct {
		LocalID string `json:"localId"`
	}
	if json.Unmarshal(args, &in) != nil || in.LocalID == "" {
		return nil, fmt.Errorf("%s needs %q", removeBrowser, "localId")
	}
	defer a.bridge.Rescan() // also after an error: the browser is closed
	return nil, a.browsers.remove(ctx, in.LocalID)
}

func browserDevice(id, label string, sessionOnly bool) devicebridge.LocalDevice {
	return devicebridge.LocalDevice{LocalID: devicebridge.BrowserLocalID(id), Kind: devicebridge.BrowserKind, Serial: id, Label: label, SessionOnly: sessionOnly}
}

func (b *browsers) Open(ctx context.Context, localID string) (devicebridge.Link, error) {
	id := strings.TrimPrefix(localID, devicebridge.BrowserLocalID(""))
	if t := b.tabs.get(id); t != nil {
		return newStreamLink(func(ctx context.Context, conn io.ReadWriteCloser) error {
			return b.tabs.stream(ctx, t, conn)
		}, browserEnd), nil
	}
	if b.isolated == nil {
		return nil, devicebridge.ErrNotAttached
	}
	if g, err := b.isolated.Grants.Get(id); err != nil || !g.Control.Active(time.Now()) {
		return nil, devicebridge.ErrNotAttached
	}
	attached := make(chan error, 1)
	link := newStreamLink(func(ctx context.Context, conn io.ReadWriteCloser) error {
		s, err := b.attach(ctx, id)
		attached <- err
		if err != nil {
			conn.Close()
			return err
		}
		return s.Serve(ctx, conn)
	}, browserEnd)
	var err error
	select {
	case err = <-attached:
	case <-time.After(attachGrace):
	case <-ctx.Done():
		err = ctx.Err()
	}
	if err != nil {
		link.Close()
		<-link.Released()
		return nil, err
	}
	return link, nil
}

// attach is the live session of the grant, or a new one. ctx ends with the lease, so a
// browser that nobody waits for doesn't start.
func (b *browsers) attach(ctx context.Context, grant string) (*browserbridge.Session, error) {
	ctx, cancel := context.WithTimeout(ctx, attachTime)
	defer cancel()
	for {
		if s := b.isolated.Session(grant); s != nil {
			select {
			case <-s.Done(): // its browser is still closing
			default:
				return s, nil
			}
		}
		s, err := b.isolated.Attach(ctx, grant, "")
		if !errors.Is(err, browserbridge.ErrLive) {
			b.changed() // its first page may lead to another website
			return s, err
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(50 * time.Millisecond):
		}
	}
}

// browserEnd is the end of a stream for the device bridge. What the agent did wrong, or
// the user ended, is no fault of the browser.
func browserEnd(err error) devicebridge.LinkEvent {
	var told *browserbridge.Error // the agent has got it
	switch {
	case errors.Is(err, devicebridge.ErrNotAttached), errors.Is(err, nativemessaging.ErrNoShare):
		return devicebridge.LinkEvent{Closed: devicebridge.Unplugged}
	case err == nil, errors.As(err, &told):
		return devicebridge.LinkEvent{Closed: devicebridge.EOF}
	}
	return devicebridge.LinkEvent{Closed: devicebridge.Failed, Error: err.Error()}
}

// HeldByOther: only the device bridge opens these.
func (b *browsers) HeldByOther(string) (by devicebridge.Holder, held, known bool) {
	return by, false, false
}
