// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// portal is a PCB maker's website, on two other origins too: a payment provider
// and an unrelated site.
type portal struct {
	vendor, payment, other *httptest.Server

	paymentHits, otherHits atomic.Int32
	// orders are what reached the cart.
	orders atomic.Int32
}

func newPortal(t *testing.T) *portal {
	p := &portal{}
	page := func(w http.ResponseWriter, body string) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		fmt.Fprintf(w, `<!doctype html><title>PCB</title><body>%s</body>`, body)
	}
	p.payment = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/favicon.ico":
			return
		case "/frame":
			page(w, "frame secret")
			return
		}
		p.paymentHits.Add(1)
		page(w, "payment page "+html.EscapeString(r.URL.Path+r.FormValue("amount"))+` <input type="file" name="gerber" aria-label="Gerber">`)
	}))
	p.other = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		p.otherHits.Add(1)
		page(w, "elsewhere")
	}))
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		visitor := "visitor known"
		if _, err := r.Cookie("visitor"); err != nil {
			visitor = "visitor new"
			http.SetCookie(w, &http.Cookie{Name: "visitor", Value: "1", MaxAge: 3600})
		}
		page(w, visitor+`, <span id="s">storage unknown</span>
			<script>document.getElementById('s').textContent = localStorage.seen ? 'storage known' : 'storage new'; localStorage.seen = 1</script>
			<form action="/cart" method="post" enctype="multipart/form-data">
			<select name="layers" aria-label="Layers"><option value="2">2 layers</option><option value="4">4 layers</option></select>
			<input type="text" name="quantity" aria-label="Quantity">
			<input type="file" name="gerber" aria-label="Gerber">
			<button type="submit" aria-label="Add to cart">Add to cart</button></form>
			<iframe src="`+p.payment.URL+`/frame"></iframe>`)
	})
	mux.HandleFunc("POST /cart", func(w http.ResponseWriter, r *http.Request) {
		f, h, err := r.FormFile("gerber")
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		content, _ := io.ReadAll(f)
		p.orders.Add(1)
		page(w, fmt.Sprintf(`cart: %s, %x, layers %s, quantity %s
			<a href="/pay" aria-label="Pay">Pay</a>
			<button type="button" data-popup="%s/help" onclick="window.open(this.dataset.popup)" aria-label="Help">Help</button>
			<a href="%s/ad" target="_blank" aria-label="Offer">Offer</a>
			<form method="post" enctype="multipart/form-data"><input type="text" name="amount" aria-label="Amount">
			<button type="submit" formaction="%[5]s/charge" aria-label="Charge">Charge</button></form>`,
			html.EscapeString(h.Filename), sha256.Sum256(content), html.EscapeString(r.FormValue("layers")), html.EscapeString(r.FormValue("quantity")),
			p.payment.URL, p.other.URL))
	})
	mux.HandleFunc("GET /pay", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, p.payment.URL+"/checkout?token=secret", http.StatusFound)
	})
	p.vendor = httptest.NewServer(mux)
	for _, s := range []*httptest.Server{p.vendor, p.payment, p.other} {
		t.Cleanup(s.Close)
	}
	return p
}

// user is an agent with a session: refs by the names on the page.
type user struct {
	*client
	n int
}

func (u *user) do(r *Request, want ErrorCode) *Response {
	u.t.Helper()
	u.n++
	return u.run(fmt.Sprint("r", u.n), r, want)
}

func (u *user) ref(name string) string {
	u.t.Helper()
	nodes := u.do(snapshot(), 0).GetSnapshot().GetNodes()
	for _, n := range nodes {
		if n.GetName() == name && n.GetElementRef() != "" {
			return n.GetElementRef()
		}
	}
	u.t.Fatalf("there is no %q in %+v", name, nodes)
	return ""
}

func (u *user) sees(text string) {
	u.t.Helper()
	r := waitText(text)
	r.TimeoutMs = 5000
	u.do(r, 0)
}

func (u *user) goTo(url string, want ErrorCode) *Response {
	u.t.Helper()
	return u.do(navigate(url), want)
}

type bench struct {
	t      *testing.T
	portal *portal
	file   GrantFile
	launch func(t *testing.T, o *Options)
}

func (b bench) manager() *Manager {
	b.t.Helper()
	o := Options{Storage: b.file}
	b.launch(b.t, &o)
	m, err := New(b.t.Context(), o)
	if err != nil {
		b.t.Fatal(err)
	}
	b.t.Cleanup(m.Close)
	return m
}

func (b bench) grant(m *Manager, control Policy) string {
	b.t.Helper()
	g, err := m.Grants.Create(b.t.Context(), NewGrant{Origins: []string{b.portal.vendor.URL}, Control: control})
	if err != nil {
		b.t.Fatal(err)
	}
	return g.ID
}

func (b bench) attach(m *Manager, grant string) (*Session, *user) {
	b.t.Helper()
	ctx, cancel := context.WithTimeout(b.t.Context(), 60*time.Second)
	defer cancel()
	s, err := m.Attach(ctx, grant, "")
	if err != nil {
		b.t.Fatal(err)
	}
	return s, &user{client: connect(b.t, s)}
}

func within[T any](t *testing.T, what string, c <-chan T) T {
	t.Helper()
	select {
	case v := <-c:
		return v
	case <-time.After(3 * patience):
		t.Fatal("no end: ", what)
		panic("unreachable")
	}
}

// TestPCBCheckout proves the rules of the bridge on the portal, with the mock and
// with every real browser there is: one that is installed, or the program in
// WORKFORT_TEST_CHROME.
func TestPCBCheckout(t *testing.T) {
	checks := map[string]func(bench){
		"1 isolated profiles":     proveIsolation,
		"2 redirects and popups":  proveGates,
		"2 forms":                 proveForms,
		"3 upload":                proveUpload,
		"4 stop":                  proveStop,
		"5 restart and tab close": proveRestart,
		"6 frames":                proveFrames,
		"7 guest CLI":             proveCLI,
	}
	for browser, launch := range browsers {
		for name, check := range checks {
			t.Run(browser+"/"+name, func(t *testing.T) {
				if browser == "mock" { // several browsers at once would slow down other packages' tests
					t.Parallel()
				}
				check(bench{t, newPortal(t), GrantFile{filepath.Join(t.TempDir(), "grants.json")}, launch})
			})
		}
	}
}

var browsers = map[string]func(*testing.T, *Options){
	"mock": func(t *testing.T, o *Options) {
		o.Launcher.Dir = filepath.Join(t.TempDir(), "sessions")
		o.launch = launchMock(t)
	},
	"chrome": func(t *testing.T, o *Options) {
		needsPipes(t)
		binary := os.Getenv("WORKFORT_TEST_CHROME")
		if binary == "" {
			var err error
			if binary, err = FindBrowser(); err != nil {
				t.Skip(err)
			}
		}
		o.Launcher = Launcher{Binary: binary, Dir: filepath.Join(t.TempDir(), "sessions"), Headless: true}
	},
}

func proveIsolation(b bench) {
	m := b.manager()
	_, one := b.attach(m, b.grant(m, Policy{}))
	one.sees("visitor new, storage new")
	one.goTo(b.portal.vendor.URL+"/", 0)
	one.sees("visitor known, storage known") // it does keep them for itself
	_, two := b.attach(m, b.grant(m, Policy{}))
	two.sees("visitor new, storage new")
}

func gerber(b bench) (path string, content []byte) {
	b.t.Helper()
	path, content = filepath.Join(b.t.TempDir(), "gerber.zip"), append([]byte("PK\x03\x04"), bytes.Repeat([]byte{0, 0xff}, 50_000)...)
	if err := os.WriteFile(path, content, 0o600); err != nil {
		b.t.Fatal(err)
	}
	return path, content
}

func (b bench) register(m *Manager, grant, path string, origins ...string) string {
	b.t.Helper()
	id, err := m.RegisterFile(grant, path, origins...)
	if err != nil {
		b.t.Fatal(err)
	}
	return id
}

// fill orders boards, up to the cart.
func (b bench) fill(m *Manager, grant string, u *user) {
	b.t.Helper()
	path, content := gerber(b)
	u.do(choose(u.ref("Layers"), "4"), 0)
	u.do(typeText(u.ref("Quantity"), "10"), 0)
	u.do(upload(u.ref("Gerber"), b.register(m, grant, path, b.portal.vendor.URL)), 0)
	u.do(click(u.ref("Add to cart")), 0)
	u.sees(fmt.Sprintf("cart: gerber.zip, %x, layers 4, quantity 10", sha256.Sum256(content)))
}

func proveGates(b bench) {
	m := b.manager()
	grant := b.grant(m, Policy{})
	s, u := b.attach(m, grant)
	b.fill(m, grant, u)
	payment, other := b.portal.payment.URL, b.portal.other.URL

	blocked := func(kind BlockedKind, url string) string {
		b.t.Helper()
		held, ok := s.Blocked()
		if !ok || held.Kind != kind || held.URL != url {
			b.t.Fatalf("held: %+v, want the %s to %s", held, kind, url)
		}
		return held.ID
	}

	// A redirect to an origin that isn't approved waits before it is sent.
	e := u.do(click(u.ref("Pay")), CodeOriginApprovalRequired).GetError()
	if strings.Contains(e.GetMessage(), "secret") || strings.Contains(e.GetMessage(), "://") || e.GetNotExecuted() {
		b.t.Errorf("the error is %+v", e)
	}
	id := blocked(BlockedNavigation, payment+"/checkout?token=secret")
	u.do(snapshot(), CodeOriginApprovalRequired)
	if err := s.Deny(id); err != nil {
		b.t.Fatal(err)
	}
	u.sees("cart: gerber.zip") // still there
	if err := s.Approve(b.t.Context(), id); err != ErrNotHeld {
		b.t.Error("approved what was denied:", err)
	}
	u.goTo(payment+"/checkout", CodeOriginApprovalRequired)
	u.goTo("file:///etc/passwd", CodeInvalidRequest)
	if n := b.portal.paymentHits.Load(); n != 0 {
		b.t.Fatalf("%d requests got out before the approval", n)
	}
	u.do(click(u.ref("Pay")), CodeOriginApprovalRequired)
	if err := s.Approve(b.t.Context(), blocked(BlockedNavigation, payment+"/checkout?token=secret")); err != nil {
		b.t.Fatal(err)
	}
	u.sees("payment page /checkout")
	if u.do(screenshot(nil), 0); !bytes.HasPrefix(u.picture, []byte("\x89PNG")) {
		b.t.Errorf("after the approval: %d bytes", len(u.picture))
	}
	if got := u.do(snapshot(), 0).GetSnapshot().GetTargetOrigin(); got != payment {
		b.t.Error("the page is of", got)
	}
	if n := b.portal.paymentHits.Load(); n != 1 {
		b.t.Errorf("%d requests after the approval", n)
	}

	// A popup needs an approval of its own, also to an approved origin.
	cart := func() {
		b.t.Helper()
		u.goTo(b.portal.vendor.URL+"/", 0)
		b.fill(m, grant, u)
	}
	cart()
	u.do(click(u.ref("Help")), CodePopupBlocked)
	u.do(snapshot(), 0) // the page itself goes on
	if n := b.portal.paymentHits.Load(); n != 1 {
		b.t.Errorf("the popup got out: %d requests", n)
	}
	if err := s.Approve(b.t.Context(), blocked(BlockedPopup, payment+"/help")); err != nil {
		b.t.Fatal(err)
	}
	u.sees("payment page /help") // in the same tab
	cart()
	u.do(click(u.ref("Help")), 0)
	u.sees("payment page /help")
	if n := b.portal.paymentHits.Load(); n != 3 {
		b.t.Errorf("%d requests after two popups", n)
	}

	cart()
	u.do(click(u.ref("Offer")), CodePopupBlocked)
	if err := s.Deny(blocked(BlockedPopup, other+"/ad")); err != nil {
		b.t.Fatal(err)
	}
	u.sees("cart: gerber.zip")
	if n := b.portal.otherHits.Load(); n != 0 {
		b.t.Errorf("%d requests to a website that was never approved", n)
	}
}

// proveForms is about what can't be asked for again: a form to another website
// waits with all that is in it, and goes nowhere when the session ends.
func proveForms(b bench) {
	m := b.manager()
	charge := func() (string, *Session, *user) {
		b.t.Helper()
		grant := b.grant(m, Policy{})
		s, u := b.attach(m, grant)
		b.fill(m, grant, u)
		u.do(typeText(u.ref("Amount"), "42"), 0)
		u.do(click(u.ref("Charge")), CodeOriginApprovalRequired)
		return grant, s, u
	}
	grant, s, _ := charge()
	if err := m.Revoke(b.t.Context(), grant); err != nil {
		b.t.Fatal(err)
	}
	within(b.t, "the session", s.Done())
	for end := time.Now().Add(patience); m.Session(grant) != nil && time.Now().Before(end); {
		time.Sleep(10 * time.Millisecond)
	}
	if n := b.portal.paymentHits.Load(); n != 0 {
		b.t.Errorf("%d requests got out when the grant was revoked", n)
	}
	_, s, u := charge()
	held, _ := s.Blocked()
	if err := s.Approve(b.t.Context(), held.ID); err != nil {
		b.t.Fatal(err)
	}
	u.sees("payment page /charge42")
	if n := b.portal.paymentHits.Load(); n != 1 {
		b.t.Errorf("%d requests after the approval", n)
	}
}

func proveUpload(b bench) {
	m := b.manager()
	grant := b.grant(m, Policy{})
	_, u := b.attach(m, grant)
	path, _ := gerber(b)
	ref := u.ref("Gerber")
	u.do(upload(ref, path), CodeFileNotApproved)
	u.do(upload(ref, "file://"+path), CodeFileNotApproved)
	u.do(upload(ref, b.register(m, grant, path, b.portal.payment.URL)), CodeFileOriginMismatch)
	u.do(upload(ref, b.register(m, b.grant(m, Policy{}), path, b.portal.vendor.URL)), CodeFileNotApproved)
	good := b.register(m, grant, path, b.portal.vendor.URL)
	if strings.Contains(good, "gerber") {
		b.t.Error("the ID tells about the file:", good)
	}
	u.do(upload(u.ref("Quantity"), good), CodeInvalidRequest)
	b.fill(m, grant, u)
	if n := b.portal.orders.Load(); n != 1 {
		b.t.Errorf("%d carts", n)
	}
	// On an approved website that isn't the file's, the same ID is refused.
	if err := m.Grants.ApproveOrigin(b.t.Context(), grant, b.portal.payment.URL, false); err != nil {
		b.t.Fatal(err)
	}
	u.goTo(b.portal.payment.URL+"/files", 0)
	u.do(upload(u.ref("Gerber"), good), CodeFileOriginMismatch)
	u.do(click(ref), CodeInvalidRequest)
}

// proveFrames is about the payment frame in the vendor's page.
func proveFrames(b bench) {
	m := b.manager()
	grant := b.grant(m, Policy{})
	_, u := b.attach(m, grant)
	u.sees("visitor new")
	secret := func() bool { return strings.Contains(u.do(snapshot(), 0).String(), "secret") }
	if secret() {
		b.t.Error("the snapshot has a frame that isn't approved")
	}
	if e := u.do(screenshot(nil), CodeOriginApprovalRequired).GetError(); !e.GetNotExecuted() {
		b.t.Error("the refused screenshot may have touched the page")
	}
	hidden := waitText("frame secret")
	hidden.TimeoutMs = 500
	u.do(hidden, CodeTimeout)
	if err := m.Grants.ApproveOrigin(b.t.Context(), grant, b.portal.payment.URL, false); err != nil {
		b.t.Fatal(err)
	}
	u.sees("frame secret")
	if !secret() {
		b.t.Error("the snapshot doesn't have the approved frame")
	}
	u.do(screenshot(nil), 0)
}

func proveStop(b bench) {
	m := b.manager()
	s, u := b.attach(m, b.grant(m, Policy{}))
	add := u.ref("Add to cart")
	u.ask("flying", waitFor(60_000))
	u.ask("waiting", click(add))
	u.capabilities() // both have arrived
	running(b.t, s, "flying")
	start := time.Now()
	s.Stop()
	if e := u.result("flying", CodeCancelled).GetError(); e.GetNotExecuted() {
		b.t.Error("the running action is said to have done nothing")
	}
	if e := u.result("waiting", CodeCancelled).GetError(); !e.GetNotExecuted() {
		b.t.Error("the waiting action may have done something")
	}
	u.ends(CodeCancelled)
	if d := time.Since(start); d > 2*time.Second {
		b.t.Error("Stop took", d)
	}
	connect(b.t, s).ends(CodeCancelled)
	if n := b.portal.orders.Load(); n != 0 {
		b.t.Errorf("%d orders after Stop", n)
	}
	s.Resume()
	u = &user{client: connect(b.t, s)}
	u.sees("visitor new")
	u.do(typeText(add, "x"), CodeInvalidRequest) // the ref is still good, but no text field
}

func proveRestart(b bench) {
	m := b.manager()
	grant, brief := b.grant(m, UntilRevoked()), b.grant(m, Policy{})
	if _, u := b.attach(m, grant); u.Hello.SessionGeneration != 1 || u.Hello.TargetOrigin != b.portal.vendor.URL {
		b.t.Errorf("hello: %+v", u.Hello)
	}
	m.Close()

	m = b.manager() // asks nobody
	if _, err := m.Attach(b.t.Context(), brief, ""); err != ErrNoGrant {
		b.t.Error("a grant for one session is still there:", err)
	}
	s, u := b.attach(m, grant)
	if u.Hello.SessionGeneration != 2 {
		b.t.Errorf("hello: %+v", u.Hello)
	}
	if _, err := m.Attach(b.t.Context(), grant, ""); err != ErrLive {
		b.t.Error("a second browser for one grant:", err)
	}

	// The owner opens another tab, and closes this one.
	tab := s.tab.(*tab)
	if err := tab.cdp.invoke(b.t.Context(), "", "Target.createTarget", object{"url": b.portal.vendor.URL}, nil); err != nil {
		b.t.Fatal(err)
	}
	u.sees("visitor new")
	u.ask("flying", waitFor(60_000))
	// A request that comes after the end gets no answer.
	for running, late := false, time.Now().Add(patience); !running; time.Sleep(time.Millisecond) {
		if time.Now().After(late) {
			b.t.Fatal("the request doesn't run")
		}
		s.mu.Lock()
		running = s.stream != nil && s.stream.running != nil
		s.mu.Unlock()
	}
	tab.cdp.post("", "Target.closeTarget", object{"targetId": tab.target})
	u.result("flying", CodeTargetClosed)
	u.ends(CodeTargetClosed)
	if err := within(b.t, "the stream", u.served); CodeOf(err) != CodeTargetClosed {
		b.t.Error("the stream ended with", err)
	}
	for end := time.Now().Add(patience); m.Session(grant) != nil; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(end) {
			b.t.Fatal("the session is still live")
		}
	}
	if !m.Grants.controls(grant) {
		b.t.Error("closing the tab revoked the grant")
	}
	s, u = b.attach(m, grant)
	old := snapshot()
	old.RequestId, old.SessionGeneration = "old", 2
	u.write(old)
	u.result("old", CodeStaleSession)
	if u.Hello.SessionGeneration != 3 {
		b.t.Errorf("hello: %+v", u.Hello)
	}

	u.sees("visitor new")
	if err := m.Revoke(b.t.Context(), grant); err != nil {
		b.t.Fatal(err)
	}
	within(b.t, "the session", s.Done())
	u.ends(CodeCancelled)
	if err := within(b.t, "the stream", u.served); CodeOf(err) != CodeCancelled {
		b.t.Error("the stream ended with", err)
	}
	m.Close()
	if left := b.manager().Grants.List(); len(left) != 0 {
		b.t.Errorf("after Revoke: %+v", left)
	}
}
