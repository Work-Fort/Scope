// SPDX-License-Identifier: Apache-2.0

// Package browserbridge lets an agent use a browser on the owner's computer, in
// steps that the owner has allowed.
//
// The owner's side is Manager and Session: grants, files, Stop, Revoke and the
// decision about what is blocked. The agent's side is the protocol on a stream
// (workfort.scope.v1, protocol.go), which has typed actions and nothing else. Between them stands
// the tab (tab.go) of a browser with an empty profile (isolated.go).
package browserbridge

import (
	"context"
	"errors"
	"log/slog"
	"sync"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/browserv1"
)

type Options struct {
	Launcher Launcher
	// Storage keeps the standing grants; see GrantFile.
	Storage GrantStorage
	// OnBlocked tells the owner that a decision waits: Session.Approve or Deny.
	// It has a goroutine of its own. While Attach still runs, there is no Session
	// yet: ask Session.Blocked after it. Optional.
	OnBlocked func(grantID string, b Blocked)
	// OnUnblocked tells that a decision may not be needed any more: it was made, the page
	// went elsewhere, or the browser is closing. Session.Blocked says what waits now. It
	// has a goroutine of its own. Optional.
	OnUnblocked func(grantID string)
	Log         *slog.Logger

	// launch is Launcher.Launch, except in tests.
	launch func(ctx context.Context) (*Browser, error)
}

// Manager has the grants and their live sessions, at most one for each.
type Manager struct {
	Grants *Grants

	options Options
	files   files

	mu     sync.Mutex
	live   map[string]*live
	closed bool
	wg     sync.WaitGroup
}

type live struct {
	session *Session // nil while the browser starts
}

var (
	ErrLive   = errors.New("this grant already has a browser open")
	errClosed = errors.New("the browser bridge is closed")
)

// New loads the grants and deletes what a crash left behind. No browser starts.
func New(ctx context.Context, o Options) (*Manager, error) {
	if o.Log == nil {
		o.Log = slog.Default()
	}
	if o.OnBlocked == nil {
		o.OnBlocked = func(string, Blocked) {}
	}
	if o.OnUnblocked == nil {
		o.OnUnblocked = func(string) {}
	}
	if o.launch == nil {
		o.launch = o.Launcher.Launch
	}
	grants, err := OpenGrants(ctx, o.Storage, nil)
	if err != nil {
		return nil, err
	}
	if err := o.Launcher.Sweep(); err != nil {
		o.Log.Warn("browser bridge: old profiles are still there", "error", err)
	}
	return &Manager{Grants: grants, options: o, live: map[string]*live{}}, nil
}

// Attach opens a new browser for a grant, at address, or at the grant's first
// website when that is empty. A grant without a website starts on an empty page.
func (m *Manager) Attach(ctx context.Context, grantID, address string) (*Session, error) {
	grant, err := m.Grants.Get(grantID)
	if err != nil {
		return nil, err
	}
	if address == "" && len(grant.Origins) > 0 {
		address = grant.Origins[0] + "/"
	}
	place := &live{}
	m.mu.Lock()
	switch {
	case m.closed:
		err = errClosed
	case m.live[grantID] != nil:
		err = ErrLive
	default:
		m.live[grantID] = place
	}
	m.mu.Unlock()
	if err != nil {
		return nil, err
	}
	s, browser, t, err := m.open(ctx, grant, address)
	if err != nil {
		m.leave(grantID, place)
		return nil, err
	}

	m.mu.Lock()
	place.session = s
	closed := m.closed
	m.wg.Add(1)
	m.mu.Unlock()
	go func() {
		defer m.wg.Done()
		select {
		case <-t.closed:
			s.end(errTabClosed())
		case <-s.done:
		}
		t.shut()
		if err := browser.Close(); err != nil {
			m.options.Log.Warn("browser bridge: could not clean up", "error", err)
		}
		m.Grants.endSession(grantID)
		if _, err := m.Grants.Get(grantID); err != nil {
			m.files.forget(grantID)
		}
		m.leave(grantID, place)
	}()
	// Revoke and Close didn't find the session while it was opening.
	if closed {
		s.end(errTabClosed())
		return nil, errClosed
	}
	if _, err := m.Grants.Get(grantID); err != nil {
		s.end(errRevoked())
		return nil, err
	}
	return s, nil
}

func (m *Manager) open(ctx context.Context, grant Grant, address string) (*Session, *Browser, *tab, error) {
	grantID := grant.ID
	if err := m.Grants.attach(grantID); err != nil {
		return nil, nil, nil, err
	}
	browser, err := m.options.launch(ctx)
	if err != nil {
		return nil, nil, nil, err
	}
	var downloads string
	if grant.AllowDownloads {
		if downloads, err = browser.downloads(); err != nil {
			return nil, nil, nil, errors.Join(err, browser.Close())
		}
	}
	t, err := openTab(ctx, browser.transport, tabPolicy{
		downloads: downloads,

		origin:  func(o string) bool { return m.Grants.allowsOrigin(grantID, o) },
		popup:   func(o string) bool { return m.Grants.allowsPopup(grantID, o) },
		file:    func(id, o string) (string, error) { return m.files.resolve(grantID, id, o) },
		blocked: func(b Blocked) { go m.options.OnBlocked(grantID, b) },

		unblocked: func() { go m.options.OnUnblocked(grantID) },
	})
	if err != nil {
		return nil, nil, nil, errors.Join(err, browser.Close())
	}
	if address != "" {
		_, err = t.perform(ctx, &Request{Action: &browserv1.BrowserBridgeRequest_Navigate{Navigate: &browserv1.BrowserNavigateAction{Url: address}}})
	}
	// A page that redirects elsewhere waits for the owner; the session is open.
	if _, held := t.heldNow(); err != nil && !held {
		t.shut()
		return nil, nil, nil, errors.Join(err, browser.Close())
	}
	s := newSession(m.Grants, grantID, t)
	s.decide, s.held, s.shared = t.decide, t.heldNow, func() fileSource { return m.files.of(grantID).list }
	return s, browser, t, nil
}

func (m *Manager) leave(grantID string, place *live) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.live[grantID] == place {
		delete(m.live, grantID)
	}
}

// Session is the live session of a grant, or nil.
func (m *Manager) Session(grantID string) *Session {
	m.mu.Lock()
	defer m.mu.Unlock()
	if place := m.live[grantID]; place != nil {
		return place.session
	}
	return nil
}

// RegisterFile lets the agent of a grant upload one file of this computer to the
// given websites, under the ID that it returns. Only the owner's side may call it.
func (m *Manager) RegisterFile(grantID, path string, origins ...string) (fileID string, err error) {
	if _, err := m.Grants.Get(grantID); err != nil {
		return "", err
	}
	return m.files.register(grantID, path, false, origins)
}

// RegisterFolder is RegisterFile for all files that are in a folder and its subfolders when
// the agent asks. The ID that it returns is no file's: the agent has to list them.
func (m *Manager) RegisterFolder(grantID, path string, origins ...string) (folderID string, err error) {
	if _, err := m.Grants.Get(grantID); err != nil {
		return "", err
	}
	return m.files.register(grantID, path, true, origins)
}

func errRevoked() *Error { return fail(CodeCancelled, "the owner has revoked the permission") }

// Revoke deletes the grant and ends its live session. The session ends also when
// the grant can't be deleted from the storage, which is the error then.
func (m *Manager) Revoke(ctx context.Context, grantID string) error {
	err := m.Grants.revoke(ctx, grantID)
	m.files.forget(grantID)
	if s := m.Session(grantID); s != nil {
		s.end(errRevoked())
	}
	return err
}

// End closes the live session of a grant, as closing the tab does.
func (m *Manager) End(grantID string) {
	if s := m.Session(grantID); s != nil {
		s.end(errTabClosed())
	}
}

// Close ends every session, and returns when their profiles are deleted.
func (m *Manager) Close() {
	m.mu.Lock()
	m.closed = true
	var sessions []*Session
	for _, place := range m.live {
		if place.session != nil {
			sessions = append(sessions, place.session)
		}
	}
	m.mu.Unlock()
	for _, s := range sessions {
		s.end(errTabClosed())
	}
	m.wg.Wait()
}
