// SPDX-License-Identifier: Apache-2.0

package server

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"sync"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

// user is someone with the shell open: their events, badge counts and
// notification streams. Nothing here is shared between users.
//
// On the web server a user exists while one of their shells is connected. When
// one of their sessions ends (sign-out, revocation, expiry) or can't be checked,
// all of it stops at once: every connection closes, and the streams. Another
// session that is still good just connects again.
//
// The private host has one user, that of the main fort, until it switches to another.
type user struct {
	owner domain.Owner
	hub   *hub
	ctx   context.Context // ends with the user
	end   context.CancelFunc
	conns map[*conn]bool // guarded by users.mu
	// streaming: its streams were started. Guarded by users.mu.
	streaming bool
}

// conn is one open shell connection.
type conn struct {
	cookie string        // the Cookie header it was opened with
	check  chan struct{} // its session is to be checked now
}

func (c *conn) header() http.Header { return http.Header{"Cookie": {c.cookie}} }

type users struct {
	streams func(ctx context.Context, u *user)

	mu        sync.Mutex
	connected map[domain.Owner]*user
	closed    bool
	running   bool           // startLocal was called
	wg        sync.WaitGroup // the users' streams
}

func (us *users) addLocked(o domain.Owner) *user {
	u := &user{owner: o, hub: newHub(), conns: map[*conn]bool{}}
	u.ctx, u.end = context.WithCancel(context.Background())
	us.connected[o] = u
	return u
}

// start runs the user's streams until the user ends.
func (us *users) startLocked(u *user) {
	u.streaming = true
	us.wg.Go(func() { us.streams(u.ctx, u) })
}

// startLocal is for the private host.
func (us *users) startLocal() {
	us.mu.Lock()
	defer us.mu.Unlock()
	for o, u := range us.connected {
		if o.Local() && !us.closed && !u.streaming {
			us.startLocked(u)
		}
	}
	us.running = true
}

// switchLocal ends the private host's user of one fort, with their shells and
// streams, and begins the one of another.
func (us *users) switchLocal(o domain.Owner, stream bool) {
	us.mu.Lock()
	defer us.mu.Unlock()
	if us.closed {
		return
	}
	for old, u := range us.connected {
		if old.Local() {
			u.end()
			delete(us.connected, old)
		}
	}
	if u := us.addLocked(o); stream && us.running {
		us.startLocked(u)
	}
}

// join registers a connection of o, and starts their streams if it is the first.
// It returns nil when the server stops, and in an app for a fort that isn't the main
// one any more.
func (us *users) join(o domain.Owner, cookie string) (*user, *conn) {
	us.mu.Lock()
	defer us.mu.Unlock()
	if us.closed {
		return nil, nil
	}
	u := us.connected[o]
	if u == nil && o.Local() {
		return nil, nil
	}
	if u == nil {
		u = us.addLocked(o)
		us.startLocked(u)
	}
	c := &conn{cookie: cookie, check: make(chan struct{}, 1)}
	u.conns[c] = true
	return u, c
}

// leave ends the user with their last connection.
func (us *users) leave(u *user, c *conn) {
	us.mu.Lock()
	defer us.mu.Unlock()
	delete(u.conns, c)
	if len(u.conns) > 0 || u.owner.Local() {
		return
	}
	u.end()
	if us.connected[u.owner] == u { // else someone connected anew
		delete(us.connected, u.owner)
	}
}

func (u *user) usesLocked(cookie string) bool {
	for c := range u.conns {
		if cookie != "" && c.cookie == cookie {
			return true
		}
	}
	return false
}

// stop ends the user o, if any, and every user connected with cookie. It returns
// the cookies they used.
func (us *users) stop(o *domain.Owner, cookie string) (used []string) {
	us.mu.Lock()
	defer us.mu.Unlock()
	for owner, u := range us.connected {
		if owner.Local() || !(o != nil && *o == owner || u.usesLocked(cookie)) {
			continue
		}
		u.end()
		delete(us.connected, owner)
		for c := range u.conns {
			used = append(used, c.cookie)
		}
	}
	return used
}

// event tells the user's shells, if any is open.
func (us *users) event(o domain.Owner, e domain.NotificationEvent) {
	us.mu.Lock()
	u := us.connected[o]
	us.mu.Unlock()
	if u != nil {
		u.hub.event(e)
	}
}

// cookies are those of the user's open connections, without repeats.
func (us *users) cookies(u *user) (out []string) {
	us.mu.Lock()
	defer us.mu.Unlock()
	for c := range u.conns {
		out = append(out, c.cookie)
	}
	slices.Sort(out)
	return slices.Compact(out)
}

// check has the user's connections check their sessions now.
func (us *users) check(u *user) {
	us.mu.Lock()
	defer us.mu.Unlock()
	us.checkLocked(u)
}

func (us *users) checkLocked(u *user) {
	for c := range u.conns {
		select {
		case c.check <- struct{}{}:
		default: // already due
		}
	}
}

// checkCookie is check for whoever is connected with cookie.
func (us *users) checkCookie(cookie string) {
	us.mu.Lock()
	defer us.mu.Unlock()
	for _, u := range us.connected {
		if u.usesLocked(cookie) {
			us.checkLocked(u)
		}
	}
}

// checkOwner is check for whoever is connected as o.
func (us *users) checkOwner(o domain.Owner) {
	us.mu.Lock()
	defer us.mu.Unlock()
	if u := us.connected[o]; u != nil {
		us.checkLocked(u)
	}
}

// close ends everyone for good and waits for their streams, which still store
// what they received.
func (us *users) close() {
	us.mu.Lock()
	us.closed = true
	for o, u := range us.connected {
		u.end()
		delete(us.connected, o)
	}
	us.mu.Unlock()
	us.wg.Wait()
}

// session asks the fort's sign-in who the caller is. A session found to have
// ended takes the shells and streams that use it along.
func (s *Server) session(ctx context.Context, fort string, h http.Header) (domain.Caller, error) {
	c, err := s.Auth.Session(ctx, fort, h)
	if errors.Is(err, domain.ErrSignedOut) && fort == s.main() && !s.App {
		s.endUser(nil, h.Get("Cookie"))
	}
	return c, err
}

// endUser closes the shells and streams of o, if any, and of whoever is connected
// with cookie, and forgets the tokens of their sessions.
func (s *Server) endUser(o *domain.Owner, cookie string) {
	for _, c := range append(s.users.stop(o, cookie), cookie) {
		if c != "" {
			s.Auth.SignedOut(http.Header{"Cookie": {c}})
		}
	}
}

// caller is the user whose data a request is about. Without one it has answered:
// call it before anything of the request is read.
func (s *Server) caller(w http.ResponseWriter, r *http.Request) (domain.Caller, bool) {
	fort := s.main()
	if s.App && r.URL.Query().Get("fort") != "" {
		// The page says which fort it shows: what it reads or marks as read must be of
		// that one, also while the app switches to another.
		fort = r.URL.Query().Get("fort")
	}
	c, err := s.session(r.Context(), fort, r.Header)
	if s.App {
		// Its listener let the user of this machine in, whose data stays readable
		// without a sign-in to the fort.
		return domain.Caller{Owner: domain.Owner{Fort: fort}, Role: c.Role}, true
	}
	if err == nil && c.Owner.Local() {
		err = domain.ErrSignedOut // nobody's data is the web server's to give
	}
	switch {
	case err == nil:
		return c, true
	case errors.Is(err, domain.ErrSignedOut):
		http.Error(w, domain.ErrSignedOut.Error(), http.StatusUnauthorized)
	default:
		http.Error(w, domain.ErrUnavailable.Error(), http.StatusServiceUnavailable)
	}
	return c, false
}

// changer is caller for a request that changes something, which must also come
// from Scope's own page.
func (s *Server) changer(w http.ResponseWriter, r *http.Request) (domain.Caller, bool) {
	c, ok := s.caller(w, r)
	if ok && !s.ownPage(r) {
		foreign(w)
		return c, false
	}
	return c, ok
}

// recheck asks whose session a connection has now, and returns their role. Unless
// it is certainly still this user's, it ends the user.
func (s *Server) recheck(u *user, c *conn) (role string, ok bool) {
	who, err := s.Auth.Session(u.ctx, u.owner.Fort, c.header())
	switch {
	case u.ctx.Err() != nil:
		return "", false
	case s.App, err == nil && who.Owner == u.owner:
		return who.Role, true
	case errors.Is(err, domain.ErrUnavailable):
		s.users.stop(&u.owner, "") // the session may be good, and its token with it
	default:
		s.endUser(&u.owner, c.cookie)
	}
	slog.Info("closing a user's shells", "why", err)
	return "", false
}

// authRequest is called before a request goes to the sign-in service, and what
// it returns after. Signing out ends the user's shells and streams before the
// session goes. One that connected in between with the ended session goes after,
// but another session of the user may have connected again by then: that one is
// only checked. Any other change may have revoked sessions: check them.
func (s *Server) authRequest(r *http.Request, fort, path string) (after func()) {
	cookie := r.Header.Get("Cookie")
	if s.App || fort != s.main() || cookie == "" || r.Method == http.MethodGet || r.Method == http.MethodHead {
		return func() {}
	}
	if !isSignOut(path) {
		return func() { s.users.checkCookie(cookie) }
	}
	var owner *domain.Owner
	if c, err := s.session(r.Context(), fort, r.Header); err == nil {
		owner = &c.Owner
	}
	s.endUser(owner, cookie)
	return func() {
		s.endUser(nil, cookie)
		if owner != nil { // the ended session may have come with other cookies beside it
			s.users.checkOwner(*owner)
		}
	}
}
