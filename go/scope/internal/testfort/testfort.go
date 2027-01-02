// SPDX-License-Identifier: Apache-2.0

// Package testfort is a whole fort on one address for tests: Pylon, the OIDC
// provider, the sign-in service (Passport), Sharkfin and one more service.
package testfort

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// Seen is one request that reached a service.
type Seen struct {
	Method, Path, Bearer, Cookie, Probe, Body string
	// Leaked: a secret of the loopback listener came along.
	Leaked bool
}

// MediaSeen is a request for signed media, with its Sec- headers.
type MediaSeen struct {
	Path, Bearer, Cookie string
	Fetch                map[string]string
}

const Cookie = "better-auth.session_token="

type Fort struct {
	*httptest.Server
	// Provider is the OIDC provider on https, once Secure was called.
	Provider  *httptest.Server
	issuer    string
	mu        sync.Mutex
	codes     map[string]url.Values
	sessions  map[string]bool // tokens that the services take
	cookies   map[string]bool
	refresh   map[string]bool
	requests  []Seen
	media     []MediaSeen
	paths     []string // see Asked
	streams   map[*stream]bool
	origins   []string
	next      int
	Exchanges int
	// TokenLife is the lifetime of the OIDC tokens it gives out.
	TokenLife time.Duration
	// Claims go into every ID token, over the right ones.
	Claims map[string]any
	// Forged: the ID tokens aren't signed with the provider's key.
	Forged bool
	// Revoked are the refresh tokens that were ended at the provider.
	Revoked []string
	// AuthCookies are the Set-Cookie lines of the sign-in service, instead of its own.
	AuthCookies []string
	// PasswordSignIns are the requests to sign in with a password.
	PasswordSignIns []Seen

	// Audience and JWKSURL are what Pylon tells apps to check tokens with. Empty: left out.
	Audience, JWKSURL string

	// Notices: see notices.go.
	Notices Notices

	// Sentinel: see sentinel.go.
	Sentinel Sentinel

	// Previews: see preview.go.
	Previews Previews

	down, noTokens bool // of the sign-in service
}

type stream struct {
	bearer, since string
	frames        chan string
}

func newKey() *ecdsa.PrivateKey {
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		panic(err)
	}
	return k
}

// key is the provider's, and other is not.
var key, other = newKey(), newKey()

func jwks() any {
	b, err := key.PublicKey.Bytes() // 4, x, y
	if err != nil {
		panic(err)
	}
	enc := base64.RawURLEncoding.EncodeToString
	return map[string]any{"keys": []any{map[string]any{"kty": "EC", "crv": "P-256", "kid": "k", "use": "sig", "x": enc(b[1:33]), "y": enc(b[33:])}}}
}

func jwt(claims map[string]any, life time.Duration, k *ecdsa.PrivateKey) string {
	claims["exp"] = time.Now().Add(life).Unix()
	part := func(v any) string { b, _ := json.Marshal(v); return base64.RawURLEncoding.EncodeToString(b) }
	signed := part(map[string]string{"alg": "ES256", "kid": "k"}) + "." + part(claims)
	sum := sha256.Sum256([]byte(signed))
	r, s, err := ecdsa.Sign(rand.Reader, k, sum[:])
	if err != nil {
		panic(err)
	}
	return signed + "." + base64.RawURLEncoding.EncodeToString(append(r.FillBytes(make([]byte, 32)), s.FillBytes(make([]byte, 32))...))
}

func send(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(v)
}

func New(t *testing.T) *Fort {
	f := &Fort{codes: map[string]url.Values{}, sessions: map[string]bool{}, cookies: map[string]bool{}, refresh: map[string]bool{}, streams: map[*stream]bool{},
		TokenLife: time.Hour, origins: []string{"https://one.example"}}
	mux := http.NewServeMux()
	up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	mux.HandleFunc("GET /api/discovery", func(w http.ResponseWriter, r *http.Request) {
		send(w, map[string]any{"fort": "test", "oidc": map[string]any{
			"issuer_url": f.issuerURL(), "client_id": "scope-app", "scopes": []string{"openid", "profile"}}})
	})
	mux.HandleFunc("GET /api/services", func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		origins, audience, keys, sentinel := f.origins, f.Audience, f.JWKSURL, f.Sentinel.On
		f.mu.Unlock()
		var ceremony []any
		for i, o := range origins {
			ceremony = append(ceremony, map[string]any{"id": fmt.Sprint("keys-", i), "origin": o, "rp_id": strings.TrimPrefix(o, "https://"), "revision": "7"})
		}
		services := []any{
			map[string]any{"name": "sharkfin", "label": "Sharkfin", "route": "/chat", "base_url": f.URL + "/sf", "ui": true, "connected": true,
				"notification_path": "/api/v1/notifications/subscribe"},
			map[string]any{"name": "admin-only", "label": "Admin", "route": "/a", "base_url": f.URL + "/sf", "connected": true, "admin_only": true},
			map[string]any{"name": "hosted", "label": "Hosted", "route": "/h", "base_url": f.URL + "/sf", "connected": true, "project_id": "prj_1"},
		}
		if sentinel {
			services = append(services, map[string]any{"name": "sentinel", "label": "Devices", "route": "/sentinel", "base_url": f.URL + "/sentinel", "connected": true})
		}
		answer := map[string]any{"preview_origin_pattern": f.Previews.pattern(), "ceremony_origins": ceremony, "services": services}
		if audience != "" {
			answer["oidc_audience"] = audience
		}
		if keys != "" {
			answer["oidc_jwks_url"] = keys
		}
		if active := f.Notices.of(r); len(active) > 0 {
			answer["maintenance_notices"] = active
		}
		send(w, answer)
	})
	f.Notices.routes(mux)
	f.Previews.routes(mux)
	mux.HandleFunc("/sentinel/", f.sentinel)
	mux.HandleFunc("GET /api/theme", func(w http.ResponseWriter, r *http.Request) {
		send(w, map[string]any{"theme": "reef"})
	})
	mux.HandleFunc("GET /.well-known/openid-configuration", func(w http.ResponseWriter, r *http.Request) {
		at := f.issuerURL()
		send(w, map[string]any{"issuer": at, "authorization_endpoint": at + "/authorize", "token_endpoint": at + "/token",
			"revocation_endpoint": at + "/revoke", "jwks_uri": at + "/jwks"})
	})
	mux.HandleFunc("GET /jwks", func(w http.ResponseWriter, r *http.Request) { send(w, jwks()) })
	mux.HandleFunc("GET /authorize", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		f.mu.Lock()
		f.next++
		code := fmt.Sprintf("code-%d", f.next)
		f.codes[code] = q
		f.mu.Unlock()
		http.Redirect(w, r, q.Get("redirect_uri")+"?"+url.Values{"code": {code}, "state": {q.Get("state")}}.Encode(), http.StatusFound)
	})
	mux.HandleFunc("POST /revoke", func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.Revoked = append(f.Revoked, r.FormValue("token"))
		delete(f.refresh, r.FormValue("token"))
	})
	mux.HandleFunc("POST /token", func(w http.ResponseWriter, r *http.Request) {
		r.ParseForm()
		f.mu.Lock()
		defer f.mu.Unlock()
		f.Exchanges++
		f.next++
		ok, nonce := false, ""
		if r.Form.Get("grant_type") == "refresh_token" {
			ok = f.refresh[r.Form.Get("refresh_token")]
			delete(f.refresh, r.Form.Get("refresh_token"))
		} else {
			asked, known := f.codes[r.Form.Get("code")]
			delete(f.codes, r.Form.Get("code"))
			sum := sha256.Sum256([]byte(r.Form.Get("code_verifier")))
			nonce = asked.Get("nonce")
			ok = known && asked.Get("code_challenge_method") == "S256" &&
				asked.Get("code_challenge") == base64.RawURLEncoding.EncodeToString(sum[:]) &&
				asked.Get("redirect_uri") == r.Form.Get("redirect_uri") && asked.Get("client_id") == r.Form.Get("client_id")
		}
		if !ok {
			http.Error(w, `{"error":"invalid_grant"}`, http.StatusBadRequest)
			return
		}
		claims := map[string]any{"iss": f.issuer, "aud": "scope-app", "sub": "tester", "jti": fmt.Sprint("id-", f.next)}
		if nonce != "" {
			claims["nonce"] = nonce
		}
		maps.Copy(claims, f.Claims)
		signer := key
		if f.Forged {
			signer = other
		}
		id, refresh := jwt(claims, f.TokenLife, signer), fmt.Sprint("refresh-", f.next)
		f.sessions[id], f.refresh[refresh] = true, true
		send(w, map[string]any{"id_token": id, "access_token": "access-jwt", "refresh_token": refresh, "token_type": "Bearer"})
	})
	valid := func(r *http.Request) string {
		c, err := r.Cookie("better-auth.session_token")
		f.mu.Lock()
		defer f.mu.Unlock()
		if err != nil || !f.cookies[c.Value] {
			return ""
		}
		return c.Value
	}
	mux.HandleFunc("GET /passport/v1/token", func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		off := f.noTokens
		f.mu.Unlock()
		if name := valid(r); name != "" && !off {
			send(w, map[string]any{"token": "sf-" + name})
			return
		}
		http.Error(w, "no session", http.StatusUnauthorized)
	})
	mux.HandleFunc("GET /passport/v1/get-session", func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		down := f.down
		f.mu.Unlock()
		if down {
			http.Error(w, "down", http.StatusBadGateway)
			return
		}
		name := valid(r)
		if name == "" {
			send(w, nil)
			return
		}
		role := "user"
		if strings.HasPrefix(name, "admin") {
			role = "admin"
		}
		send(w, map[string]any{"session": map[string]any{"id": "s"}, "user": map[string]any{"id": "user-" + user(name), "role": role}})
	})
	mux.HandleFunc("POST /passport/v1/sign-in/email", func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Email string }
		json.NewDecoder(r.Body).Decode(&body)
		f.mu.Lock()
		f.PasswordSignIns = append(f.PasswordSignIns, Seen{Method: r.Method, Path: r.URL.RequestURI(), Bearer: r.Header.Get("Authorization"), Cookie: r.Header.Get("Cookie")})
		cookies := f.AuthCookies
		f.mu.Unlock()
		name, _, _ := strings.Cut(body.Email, "@")
		if name == "" {
			http.Error(w, "wrong password", http.StatusUnauthorized)
			return
		}
		w.Header().Add("Set-Cookie", "__Host-workfort_session=planted; Path=/; Secure")
		if cookies == nil {
			cookies = []string{f.SignIn(name) + "; Path=/; HttpOnly; SameSite=Lax"}
		}
		for _, c := range cookies {
			w.Header().Add("Set-Cookie", c)
		}
		send(w, map[string]any{"user": map[string]any{"id": "user-" + user(name)}})
	})
	// Any other route may set cookies too.
	mux.HandleFunc("/passport/v1/update-user", func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		cookies := f.AuthCookies
		f.mu.Unlock()
		for _, c := range cookies {
			w.Header().Add("Set-Cookie", c)
		}
		send(w, map[string]any{"status": true})
	})
	mux.HandleFunc("POST /passport/v1/sign-out", func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		down := f.down
		f.mu.Unlock()
		if down {
			http.Error(w, "down", http.StatusBadGateway)
			return
		}
		f.EndSession(valid(r))
		send(w, map[string]any{"success": true})
	})
	mux.HandleFunc("/sf/api/v1/auth/session", func(w http.ResponseWriter, r *http.Request) {
		bearer := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		who := map[string]any{"id": "u", "username": "tester", "role": "admin"}
		f.mu.Lock()
		defer f.mu.Unlock()
		switch {
		case !f.sessions[bearer]:
			http.Error(w, "unauthorized", http.StatusUnauthorized)
		case r.Method == "POST":
			f.next++
			token := fmt.Sprintf("sf-session-%d", f.next)
			f.sessions[token] = true
			send(w, map[string]any{"token": token, "expires_at": "2099-01-01T00:00:00Z", "identity": who})
		case r.Method == "DELETE":
			delete(f.sessions, bearer)
			w.WriteHeader(http.StatusNoContent)
		default:
			send(w, map[string]any{"auth_method": "session", "expires_at": "2099-01-01T00:00:00Z", "identity": who})
		}
	})
	mux.HandleFunc("GET /sf/api/v1/notifications/subscribe", func(w http.ResponseWriter, r *http.Request) {
		if !f.authed(w, r, "") {
			return
		}
		c, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		st := &stream{strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "), r.URL.Query().Get("since"), make(chan string, 16)}
		f.mu.Lock()
		f.streams[st] = true
		f.mu.Unlock()
		defer func() {
			f.mu.Lock()
			defer f.mu.Unlock()
			delete(f.streams, st)
		}()
		gone := make(chan struct{})
		go func() {
			defer close(gone)
			for {
				if _, _, err := c.ReadMessage(); err != nil {
					return
				}
			}
		}()
		for {
			select {
			case m := <-st.frames:
				c.WriteMessage(websocket.TextMessage, []byte(m))
			case <-gone:
				return
			}
		}
	})
	mux.HandleFunc("GET /sf/api/v1/ws", func(w http.ResponseWriter, r *http.Request) {
		if !f.authed(w, r, "") {
			return
		}
		c, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		for {
			kind, data, err := c.ReadMessage()
			if err != nil {
				return
			}
			if string(data) == "bye" {
				c.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(4321, "done"), time.Now().Add(time.Second))
				return
			}
			c.WriteMessage(kind, data)
		}
	})
	mux.HandleFunc("GET /sf/ui/health", func(w http.ResponseWriter, r *http.Request) {
		send(w, map[string]any{"name": "sharkfin", "label": "Sharkfin", "route": "/chat"})
	})
	mux.HandleFunc("GET /sf/api/v1/events", func(w http.ResponseWriter, r *http.Request) {
		if !f.authed(w, r, "") {
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		io.WriteString(w, "data: first\n\n")
		http.NewResponseController(w).Flush()
		<-r.Context().Done() // the first event must not wait for the end
	})
	mux.HandleFunc("GET /sf/api/v1/moved", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://storage.example/f?sig=1", http.StatusFound)
	})
	// Signed media: the page of a file, whose sandbox lets scripts run in a frame that
	// asked for them, and never in a page of its own.
	mux.HandleFunc("GET /sf/media/", func(w http.ResponseWriter, r *http.Request) {
		s := MediaSeen{Path: r.URL.RequestURI(), Bearer: r.Header.Get("Authorization"), Cookie: r.Header.Get("Cookie"), Fetch: map[string]string{}}
		for name, values := range r.Header {
			if strings.HasPrefix(name, "Sec-") {
				s.Fetch[name] = strings.Join(values, ",")
			}
		}
		f.mu.Lock()
		f.media = append(f.media, s)
		f.mu.Unlock()
		policy := "sandbox"
		if r.URL.Query().Get("interactive") == "1" && s.Fetch["Sec-Fetch-Dest"] == "iframe" {
			policy = "sandbox allow-scripts"
		}
		w.Header().Set("Content-Security-Policy", policy+"; default-src 'none'")
		w.Header().Set("Content-Type", "text/html")
		io.WriteString(w, "<p>preview")
	})
	mux.HandleFunc("/sf/", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		seen := string(body)
		if len(seen) > 1<<10 {
			seen = fmt.Sprintf("%d %x", len(body), sha256.Sum256(body))
		}
		if !f.authed(w, r, seen) {
			return
		}
		w.Header().Set("X-Upload", "kept")
		w.Header().Set("Content-Type", "text/plain")
		if r.Method == http.MethodPost {
			w.WriteHeader(http.StatusCreated)
		}
		if r.Method != http.MethodHead {
			fmt.Fprintf(w, "%s %s %s", r.Method, r.URL.RequestURI(), seen)
		}
	})
	f.Server = httptest.NewServer(mux)
	f.issuer = f.URL
	t.Cleanup(func() { f.CloseClientConnections(); f.Close() })
	return f
}

// Elsewhere moves the whole fort, still on plain http, to an address that doesn't count
// as this machine's: only 127.0.0.1 does.
func (f *Fort) Elsewhere(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.2:0")
	if err != nil {
		t.Skipf("no second loopback address: %v", err) // not on Linux
	}
	inner := f.Config.Handler
	old, s := f.Server, httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		f.paths = append(f.paths, r.Method+" "+r.URL.Path)
		f.mu.Unlock()
		inner.ServeHTTP(w, r)
	}))
	s.Listener.Close()
	s.Listener = ln
	s.Start()
	old.Close()
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Server, f.issuer = s, s.URL
}

// Asked is every request since Elsewhere, whoever sent it.
func (f *Fort) Asked() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.paths)
}

// Secure moves the OIDC provider to https, as most forts have it. Clients
// built after it, and programs started after it, trust its certificate.
func (f *Fort) Secure(t *testing.T) {
	f.Provider = httptest.NewTLSServer(f.Config.Handler)
	t.Cleanup(func() { f.Provider.CloseClientConnections(); f.Provider.Close() })
	ca := filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: f.Provider.Certificate().Raw}), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("WORKFORT_CA_BUNDLE", ca)
	f.mu.Lock()
	defer f.mu.Unlock()
	f.issuer = f.Provider.URL
}

func (f *Fort) issuerURL() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.issuer
}

func (f *Fort) authed(w http.ResponseWriter, r *http.Request, body string) bool {
	s := Seen{Method: r.Method, Path: r.URL.RequestURI(), Bearer: strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "),
		Cookie: r.Header.Get("Cookie"), Probe: r.Header.Get("X-Probe"), Body: body}
	for name, values := range r.Header {
		all := strings.ToLower(name + strings.Join(values, " "))
		s.Leaked = s.Leaked || strings.Contains(all, "x-workfort-") || strings.Contains(all, "workfort-token.") || strings.Contains(all, "workfort_loopback")
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.requests = append(f.requests, s)
	if !f.sessions[s.Bearer] {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return false
	}
	return true
}

// user is whose session name is: "bob" and "bob.2" are both bob's.
func user(name string) string { u, _, _ := strings.Cut(name, "."); return u }

// SignIn makes a Passport session and returns its Cookie header. Names that
// start with admin are administrators; "bob" and "bob.2" are both bob's. The
// services take the token "sf-" + name.
func (f *Fort) SignIn(name string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.cookies[name], f.sessions["sf-"+name] = true, true
	return Cookie + name
}

// Take returns the requests since the last call, without the background's.
func (f *Fort) Take() (out []Seen) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, r := range f.requests {
		if !strings.Contains(r.Path, "/notifications/subscribe") {
			out = append(out, r)
		}
	}
	f.requests = nil
	return out
}

// TakeMedia returns the requests for signed media since the last call.
func (f *Fort) TakeMedia() []MediaSeen {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := f.media
	f.media = nil
	return out
}

// Revoke ends every session and token.
func (f *Fort) Revoke() {
	f.mu.Lock()
	defer f.mu.Unlock()
	clear(f.sessions)
	clear(f.cookies)
	clear(f.refresh)
}

// Set changes f while it is in use.
func (f *Fort) Set(change func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	change()
}

// SetOrigins changes what is registered for hardware-key ceremonies.
func (f *Fort) SetOrigins(o ...string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.origins = o
}

// Notify sends a frame on every open notification stream and says how many.
func (f *Fort) Notify(frame string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	for s := range f.streams {
		s.frames <- frame
	}
	return len(f.streams)
}

// NotifyUser is Notify for the streams of one session only.
func (f *Fort) NotifyUser(name, frame string) (n int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for s := range f.streams {
		if s.bearer == "sf-"+name {
			s.frames <- frame
			n++
		}
	}
	return n
}

// Streams are the replay cursors of a session's open notification streams.
func (f *Fort) Streams(name string) (since []string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for s := range f.streams {
		if s.bearer == "sf-"+name {
			since = append(since, s.since)
		}
	}
	return since
}

// Subscribers are the tokens of every request for a notification stream since
// the last Take.
func (f *Fort) Subscribers() (out []string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, r := range f.requests {
		if strings.Contains(r.Path, "/notifications/subscribe") {
			out = append(out, r.Bearer)
		}
	}
	return out
}

// EndSession ends one Passport session. The services go on taking its token,
// which lives as long as it lives.
func (f *Fort) EndSession(name string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.cookies, name)
}

// RefuseToken makes the services refuse a session's token.
func (f *Fort) RefuseToken(name string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.sessions, "sf-"+name)
}

// Passport changes what the sign-in service can do: answer at all, and give
// tokens.
func (f *Fort) Passport(up, tokens bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.down, f.noTokens = !up, !tokens
}

func (f *Fort) Exchanged() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.Exchanges
}

// SignedIn tells whether a Passport session goes on.
func (f *Fort) SignedIn(name string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.cookies[name]
}
