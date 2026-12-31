// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"
)

// Term is how long the owner allows something. There is no longest time.
type Term string

const (
	// TermNone: not allowed.
	TermNone Term = ""
	// TermSession ends with the live browser session, and is never stored.
	TermSession Term = "session"
	// TermUntil ends at Policy.ExpiresAt, however far away that is.
	TermUntil Term = "until"
	// TermUntilRevoked ends only when the owner revokes it.
	TermUntilRevoked Term = "until_revoked"
)

// Policy is one permission of a grant.
type Policy struct {
	Term      Term      `json:"term,omitempty"`
	ExpiresAt time.Time `json:"expires_at,omitzero"`
}

func ThisSession() Policy          { return Policy{Term: TermSession} }
func UntilRevoked() Policy         { return Policy{Term: TermUntilRevoked} }
func UntilTime(t time.Time) Policy { return Policy{Term: TermUntil, ExpiresAt: t.Round(0).UTC()} }

func (p Policy) Active(now time.Time) bool {
	switch p.Term {
	case TermSession, TermUntilRevoked:
		return true
	case TermUntil:
		return now.Before(p.ExpiresAt)
	}
	return false
}

func (p Policy) check() error {
	switch p.Term {
	case TermNone, TermSession, TermUntilRevoked:
		if p.ExpiresAt.IsZero() {
			return nil
		}
	case TermUntil:
		if !p.ExpiresAt.IsZero() {
			return nil
		}
	}
	return fmt.Errorf("the term %q does not go with its end", p.Term)
}

func (p Policy) lasting() Policy {
	if p.Term == TermSession {
		return Policy{}
	}
	return p
}

// Grant is what the owner allows, whichever tab is live or none. Its ID never
// says anything about a tab.
type Grant struct {
	ID string `json:"id"`
	// Number tells the owner's browsers apart. It stays the same as long as the grant is
	// there, and then may be used again.
	Number int `json:"number,omitempty"`
	// Origins are where the tab may be. PopupOrigins are those whose popups may
	// open, in the same tab.
	Origins      []string `json:"origins"`
	PopupOrigins []string `json:"popup_origins,omitempty"`
	// AllowAnyOrigin is the owner's choice to let the tab, and its popups, go to
	// every http and https website without asking. Origins may then be empty.
	AllowAnyOrigin bool `json:"allow_any_origin,omitempty"`
	// AllowDownloads is the owner's choice to let the browser save files, in its own
	// profile only: they are deleted with it.
	AllowDownloads bool `json:"allow_downloads,omitempty"`
	// Control is about using the browser at all.
	Control Policy `json:"control,omitzero"`
	// Ordering is about placing orders without asking the owner first. It is told
	// to the agent, not enforced: see CapUnattendedOrdering.
	Ordering Policy `json:"ordering,omitzero"`
	// Generation counts the live sessions so far, over restarts too.
	Generation uint64 `json:"generation"`
}

func (g Grant) clone() Grant {
	g.Origins, g.PopupOrigins = slices.Clone(g.Origins), slices.Clone(g.PopupOrigins)
	return g
}

var (
	ErrNoGrant = errors.New("there is no such browser grant")
	ErrExpired = errors.New("this browser grant has ended")
)

// GrantStorage keeps the standing grants over restarts. The web page must not be
// able to write to it.
type GrantStorage interface {
	// Load returns nothing when nothing was saved yet.
	Load(ctx context.Context) ([]Grant, error)
	Save(ctx context.Context, grants []Grant) error
}

// Grants are the owner's grants. Only the owner's side may have it: nothing in
// the protocol changes a grant.
type Grants struct {
	storage GrantStorage
	now     func() time.Time

	mu     sync.Mutex
	grants map[string]Grant
}

// OpenGrants loads the standing grants. now is time.Now by default.
func OpenGrants(ctx context.Context, storage GrantStorage, now func() time.Time) (*Grants, error) {
	if now == nil {
		now = time.Now
	}
	g := &Grants{storage: storage, now: now, grants: map[string]Grant{}}
	saved, err := storage.Load(ctx)
	if err != nil {
		return nil, fmt.Errorf("load browser grants: %w", err)
	}
	for _, s := range saved {
		list, err := origins(s.Origins)
		popups, err2 := origins(s.PopupOrigins)
		if s.ID == "" {
			err = errors.New("it has no ID")
		}
		if err := errors.Join(err, err2, s.Control.check(), s.Ordering.check()); err != nil {
			return nil, fmt.Errorf("load browser grants: grant %q is damaged: %w", s.ID, err)
		}
		s.Origins, s.PopupOrigins = list, popups
		s.Control, s.Ordering = s.Control.lasting(), s.Ordering.lasting()
		g.grants[s.ID] = s
	}
	// Those of an older version have none. It is the same at every start until it is saved.
	for _, s := range sorted(g.grants) {
		if s.Number < 1 {
			s.Number = g.freeNumber()
			g.grants[s.ID] = s
		}
	}
	return g, nil
}

// freeNumber is the lowest that no grant has. The caller has the lock.
func (g *Grants) freeNumber() int {
	taken := map[int]bool{}
	for _, grant := range g.grants {
		taken[grant.Number] = true
	}
	n := 1
	for taken[n] {
		n++
	}
	return n
}

// NewGrant is what the owner chooses. Control is for this session by default;
// Ordering, other websites than Origins, and downloads are not allowed by default.
type NewGrant struct {
	Origins  []string
	Control  Policy
	Ordering Policy

	AllowAnyOrigin bool
	AllowDownloads bool
}

func (g *Grants) Create(ctx context.Context, n NewGrant) (Grant, error) {
	list, err := origins(n.Origins)
	if err != nil {
		return Grant{}, err
	}
	if len(list) == 0 && !n.AllowAnyOrigin {
		return Grant{}, errors.New("a browser grant needs a website")
	}
	if n.Control.Term == TermNone {
		n.Control = ThisSession()
	}
	if err := errors.Join(n.Control.check(), n.Ordering.check()); err != nil {
		return Grant{}, err
	}
	grant := Grant{ID: newID("bgr_"), Origins: list, Control: n.Control, Ordering: n.Ordering,
		AllowAnyOrigin: n.AllowAnyOrigin, AllowDownloads: n.AllowDownloads}
	g.mu.Lock()
	defer g.mu.Unlock()
	grant.Number = g.freeNumber()
	return grant.clone(), g.put(ctx, grant)
}

// Get returns a grant also when it has expired.
func (g *Grants) Get(id string) (Grant, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	grant, ok := g.grants[id]
	if !ok {
		return Grant{}, ErrNoGrant
	}
	return grant.clone(), nil
}

// List is every grant, by ID.
func (g *Grants) List() []Grant {
	g.mu.Lock()
	defer g.mu.Unlock()
	return sorted(g.grants)
}

func (g *Grants) SetControl(ctx context.Context, id string, p Policy) error {
	return g.update(ctx, id, func(grant *Grant) error { grant.Control = p; return p.check() })
}

func (g *Grants) SetOrdering(ctx context.Context, id string, p Policy) error {
	return g.update(ctx, id, func(grant *Grant) error { grant.Ordering = p; return p.check() })
}

// ApproveOrigin lets the tab go to one more origin, and with popups also open
// that origin's popups.
func (g *Grants) ApproveOrigin(ctx context.Context, id, address string, popups bool) error {
	origin, err := OriginOf(address)
	if err != nil {
		return err
	}
	return g.update(ctx, id, func(grant *Grant) error {
		grant.Origins = add(grant.Origins, origin)
		if popups {
			grant.PopupOrigins = add(grant.PopupOrigins, origin)
		}
		return nil
	})
}

// allowAnyOrigin is AllowAnyOrigin, chosen later.
func (g *Grants) allowAnyOrigin(ctx context.Context, id string) error {
	return g.update(ctx, id, func(grant *Grant) error { grant.AllowAnyOrigin = true; return nil })
}

// revoke deletes the grant. Manager.Revoke also ends its live session. When it
// can't be saved, the grant is still gone until the next start.
func (g *Grants) revoke(ctx context.Context, id string) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if _, ok := g.grants[id]; !ok {
		return ErrNoGrant
	}
	delete(g.grants, id)
	return g.save(ctx, g.grants)
}

// attach is asked before a tab opens under the grant.
func (g *Grants) attach(id string) error {
	grant, err := g.Get(id)
	if err == nil && !grant.Control.Active(g.now()) {
		err = ErrExpired
	}
	return err
}

// nextGeneration is for a new stream, also of a grant that has expired: that
// allows nothing. It is saved before the stream has it, so that a restart can't
// use it again.
func (g *Grants) nextGeneration(ctx context.Context, id string) (generation uint64, err error) {
	err = g.update(ctx, id, func(grant *Grant) error {
		grant.Generation++
		generation = grant.Generation
		return nil
	})
	return generation, err
}

// endSession drops what was for this session only. A standing grant stays.
func (g *Grants) endSession(id string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	grant, ok := g.grants[id]
	if !ok {
		return
	}
	grant.Control, grant.Ordering = grant.Control.lasting(), grant.Ordering.lasting()
	if grant.Control == (Policy{}) && grant.Ordering == (Policy{}) {
		delete(g.grants, id)
		return
	}
	g.grants[id] = grant
}

func (g *Grants) controls(id string) bool {
	grant, err := g.Get(id)
	return err == nil && grant.Control.Active(g.now())
}

func (g *Grants) orders(id string) bool {
	grant, err := g.Get(id)
	return err == nil && grant.Ordering.Active(g.now())
}

func (g *Grants) allowsOrigin(id, origin string) bool {
	grant, err := g.Get(id)
	return err == nil && grant.allows(grant.Origins, origin)
}

func (g *Grants) allowsPopup(id, origin string) bool {
	grant, err := g.Get(id)
	return err == nil && grant.allows(grant.PopupOrigins, origin)
}

// allows is never true for what has no web origin, such as file: and chrome:.
func (g Grant) allows(list []string, origin string) bool {
	return origin != "" && (slices.Contains(list, origin) || g.AllowAnyOrigin && originOrNone(origin) == origin)
}

func (g *Grants) update(ctx context.Context, id string, change func(*Grant) error) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	grant, ok := g.grants[id]
	if !ok {
		return ErrNoGrant
	}
	grant = grant.clone()
	if err := change(&grant); err != nil {
		return err
	}
	return g.put(ctx, grant)
}

// put changes nothing when it can't be saved. The caller has the lock.
func (g *Grants) put(ctx context.Context, grant Grant) error {
	next := map[string]Grant{grant.ID: grant}
	for id, other := range g.grants {
		if id != grant.ID {
			next[id] = other
		}
	}
	if err := g.save(ctx, next); err != nil {
		return err
	}
	g.grants = next
	return nil
}

func (g *Grants) save(ctx context.Context, grants map[string]Grant) error {
	var standing []Grant
	for _, grant := range sorted(grants) {
		grant.Control, grant.Ordering = grant.Control.lasting(), grant.Ordering.lasting()
		if grant.Control != (Policy{}) || grant.Ordering != (Policy{}) {
			standing = append(standing, grant)
		}
	}
	if err := g.storage.Save(ctx, standing); err != nil {
		return fmt.Errorf("save browser grants: %w", err)
	}
	return nil
}

func sorted(grants map[string]Grant) []Grant {
	out := make([]Grant, 0, len(grants))
	for _, grant := range grants {
		out = append(out, grant.clone())
	}
	slices.SortFunc(out, func(a, b Grant) int { return bytes.Compare([]byte(a.ID), []byte(b.ID)) })
	return out
}

func add(list []string, s string) []string {
	if slices.Contains(list, s) {
		return list
	}
	return append(list, s)
}

// GrantFile is a GrantStorage in a file that only the user can read. It isn't
// among the shell's preferences, as the page can write those.
type GrantFile struct{ Path string }

type grantFile struct {
	Version int     `json:"version"`
	Grants  []Grant `json:"grants"`
}

const grantFileVersion = 1

func (f GrantFile) Load(context.Context) ([]Grant, error) {
	b, err := os.ReadFile(f.Path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var saved grantFile
	if err := json.Unmarshal(b, &saved); err != nil {
		return nil, err
	}
	if saved.Version != grantFileVersion {
		return nil, fmt.Errorf("%s has the unknown version %d", f.Path, saved.Version)
	}
	return saved.Grants, nil
}

func (f GrantFile) Save(_ context.Context, grants []Grant) error {
	b, err := json.MarshalIndent(grantFile{Version: grantFileVersion, Grants: grants}, "", "  ")
	if err != nil {
		return err
	}
	if old, err := os.ReadFile(f.Path); err == nil && bytes.Equal(old, b) {
		return nil
	} else if errors.Is(err, fs.ErrNotExist) && len(grants) == 0 {
		return nil
	}
	dir := filepath.Dir(f.Path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, filepath.Base(f.Path)+".*") // 0600
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	_, err = tmp.Write(b)
	if err = errors.Join(err, tmp.Sync(), tmp.Close()); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), f.Path)
}
