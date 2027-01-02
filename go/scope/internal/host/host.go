// SPDX-License-Identifier: Apache-2.0

// Package host is the private backend of the desktop and mobile apps: the store,
// the user's sign-in and the server, behind the loopback listener that only the
// app's own WebView can use. Native code starts it with native.Start, which
// chooses the providers, then calls Bootstrap for every page it opens.
package host

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"net/url"
	"slices"
	"strings"
	"sync"

	"github.com/Work-Fort/Scope/go/scope/internal/account"
	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/loopback"
	"github.com/Work-Fort/Scope/go/scope/internal/server"
)

// Options of a Host. Web, Store, Identity and Ports are required.
type Options struct {
	Web fs.FS // the shell's build
	// Store becomes the Host's: Close closes it, and so does a failed Start.
	Store    domain.Store
	Identity account.IdentityProvider
	Ports    server.Ports
	// Fort is the one the shell shows first; "": the one it showed last, or "default".
	// See Main.
	Fort string
	// FortsChanged tells native code that the app shows another fort, or that forts were
	// added, renamed or removed; nil is fine. It must not wait for the page.
	FortsChanged func()
	// OpenURL opens an http(s) address in the system's browser.
	OpenURL func(url string) error
	// SignedIn tells native code that a sign-in from the browser ended; nil is fine. With a
	// *domain.OtherAccount it waits for the page's finish_sign_in or cancel_sign_in.
	SignedIn func(fort string, err error)
	// Secret: see account.Account.
	Secret func(issuer string) string

	// Commands are the page's commands that native code answers itself, with Native.
	// Every service's interface can use them: see docs/frontend/host-bridge.md.
	Commands []string
	Native   func(ctx context.Context, command string, args json.RawMessage) (any, error)
	// OwnStreams: native code reads the notification streams, with NotificationAuth
	// and ApplyFrame.
	OwnStreams bool
	// AuthChanged tells native code to ask for NotificationAuth again; nil is fine.
	// It is called on a goroutine of its own.
	AuthChanged func()
}

// Host runs until Close.
type Host struct {
	Options
	db      domain.Store
	account *account.Account
	server  *server.Server
	page    *loopback.Server
	ctx     context.Context
	stop    context.CancelFunc
	done    chan struct{}

	editing   sync.Mutex // the list of forts; before switching
	switching sync.Mutex // one switch at a time
	mu        sync.Mutex
	main      string
}

// commands are all that the page can ask of native code.
var commands = []string{"get_oidc_session", "start_fort_login", "complete_oidc_callback", "check_oidc_session",
	"oidc_logout", "cancel_oidc_loopback", "open_external_url", "get_shell_preferences", "set_shell_preferences"}

// Limits of one shell preference, in bytes. The shell keeps its values under a
// third of the second.
const (
	maxPreferenceKey   = 512
	maxPreferenceValue = 256 << 10
)

func Start(ctx context.Context, o Options) (*Host, error) {
	db := o.Store
	var err error
	if o.Fort == "" {
		if o.Fort, err = lastFort(ctx, db); err != nil {
			db.Close()
			return nil, err
		}
	}
	// Those of before there was more than one fort were of this one.
	if err := db.AdoptRows(ctx, o.Fort); err != nil {
		db.Close()
		return nil, err
	}
	h := &Host{Options: o, main: o.Fort, db: db, account: account.New(db, o.Identity), done: make(chan struct{})}
	if o.Secret != nil {
		h.account.Secret = o.Secret
	}
	previews, err := loopback.StartPreviews()
	if err != nil {
		db.Close()
		return nil, err
	}
	h.server = server.New(server.Options{Ports: o.Ports, Store: db, Auth: h.account, Fort: o.Fort, Web: o.Web, App: true, Lookup: h.fort, List: h.forts,
		Previews: previews, OwnStreams: o.OwnStreams, ServicesChanged: o.AuthChanged})
	h.account.Changed = func(fort string) {
		h.server.Forget(fort)
		if o.AuthChanged != nil {
			go o.AuthChanged()
		}
		h.fortsChanged() // a fort without a name goes by its address, known since the sign-in
	}
	if h.page, err = previews.StartPage(h.server, h.invoke, slices.Concat(commands, fortCommands, outboxCommands, o.Commands)...); err != nil {
		previews.Close()
		db.Close()
		return nil, err
	}
	h.ctx, h.stop = context.WithCancel(context.WithoutCancel(ctx))
	go func() { h.server.Run(h.ctx); close(h.done) }()
	return h, nil
}

// lastFort is the fort that the app showed last.
func lastFort(ctx context.Context, db domain.Store) (string, error) {
	added, err := db.AppForts(ctx)
	if err != nil {
		return "", err
	}
	for _, f := range added {
		if f.Active {
			return f.Name, nil
		}
	}
	fort, err := db.ActiveFort(ctx)
	if fort == "" {
		fort = firstFort
	}
	return fort, err
}

// Bootstrap is what native code needs to open the page, once.
func (h *Host) Bootstrap() loopback.Bootstrap { return h.page.Bootstrap() }

func (h *Host) Close() error {
	h.account.CancelLogin()
	err := h.page.Close()
	h.stop()
	<-h.done
	return errors.Join(err, h.db.Close())
}

// fort: tokens go to the addresses the user signed in at, not to ones that were
// configured since.
func (h *Host) fort(ctx context.Context, name string) (domain.Fort, error) {
	f, err := h.account.Fort(ctx, name)
	if errors.Is(err, domain.ErrNotFound) {
		f, err = h.db.GetFort(ctx, name)
	}
	if !errors.Is(err, domain.ErrNotFound) {
		return f, err
	}
	added, lerr := h.db.AppForts(ctx)
	if lerr != nil {
		return domain.Fort{}, lerr
	}
	for _, x := range added {
		if x.Name == name && x.Pylon != "" {
			return appFort(x), nil
		}
	}
	return f, err
}

// Complete takes a workfort:// callback that the system gave native code.
func (h *Host) Complete(ctx context.Context, fort, callback string) error {
	_, err := h.account.CompleteLogin(ctx, fort, callback)
	return err
}

// view is what the page sees of a sign-in: never a token.
type view struct {
	Fort               string          `json:"fort_name"`
	Server             string          `json:"server_url"`
	Pylon              *string         `json:"pylon_url"`
	Issuer             string          `json:"issuer_url"`
	Client             string          `json:"client_id"`
	Redirect           string          `json:"redirect_uri"`
	HasSession         bool            `json:"has_session"`
	ExpiresAt          *string         `json:"expires_at"`
	Identity           json.RawMessage `json:"identity"`
	LastNotificationID int64           `json:"last_notification_id"`
}

func viewOf(s *domain.OIDCSession) *view {
	if s == nil {
		return nil
	}
	v := &view{Fort: s.FortName, Server: s.ServerURL, Issuer: s.IssuerURL, Client: s.ClientID, Redirect: s.RedirectURI,
		HasSession: s.SessionToken != "", LastNotificationID: s.LastNotificationID}
	if s.PylonURL != "" {
		v.Pylon = &s.PylonURL
	}
	if s.ExpiresAt != "" {
		v.ExpiresAt = &s.ExpiresAt
	}
	if json.Valid([]byte(s.IdentityJSON)) {
		v.Identity = json.RawMessage(s.IdentityJSON)
	}
	return v
}

func (h *Host) invoke(ctx context.Context, command string, raw json.RawMessage) (any, error) {
	if slices.Contains(h.Commands, command) {
		return h.Native(ctx, command, raw)
	}
	var a struct {
		Fort     string `json:"fort"`
		FortURL  string `json:"fortUrl"`
		Redirect string `json:"redirectUri"`
		Callback string `json:"callbackUrl"`
		URL      string `json:"url"`
		Name     string `json:"name"`
		// AllowHTTP: the user agreed to sign in over plain http.
		AllowHTTP bool `json:"allowInsecureHttp"`
		// Changes of the shell's preferences; null deletes one.
		Changes map[string]*string `json:"changes"`
		// Discard is how many waiting items the user agreed to lose.
		Discard int `json:"discard"`
	}
	if len(raw) > 0 && json.Unmarshal(raw, &a) != nil {
		return nil, errors.New("invalid arguments")
	}
	if a.Fort == "" {
		a.Fort = h.Main()
	}
	switch command {
	case "switch_fort":
		return nil, h.switchFort(ctx, a.Fort)
	case "add_fort":
		fort, err := h.addFort(ctx, a.Name, a.URL)
		return map[string]string{"fort": fort}, err
	case "rename_fort":
		return nil, h.renameFort(ctx, a.Fort, a.Name)
	case "remove_fort":
		fort, waiting, err := h.removeFort(ctx, a.Fort, a.Discard)
		if waiting > 0 {
			return unsent(waiting), err
		}
		return map[string]string{"fort": fort}, err
	case "check_fort":
		return map[string]bool{"reachable": h.server.Reachable(ctx, a.Fort)}, nil
	case "get_oidc_session":
		s, err := h.db.OIDCSession(ctx, a.Fort)
		return viewOf(s), err
	case "check_oidc_session":
		s, valid, err := h.account.CheckSession(ctx, a.Fort)
		if err != nil {
			return nil, err
		}
		out := map[string]any{"authenticated": valid, "expires_at": nil, "identity": nil}
		if valid {
			v := viewOf(s)
			out["expires_at"], out["identity"] = v.ExpiresAt, v.Identity
		}
		return out, nil
	case "start_fort_login":
		authURL, state, err := h.account.StartLogin(ctx, a.Fort, a.FortURL, a.Redirect, a.AllowHTTP, func(callback string) {
			err := h.Complete(h.ctx, a.Fort, callback)
			if h.SignedIn != nil {
				h.SignedIn(a.Fort, err)
			}
		})
		var plain *domain.HTTPConfirmation
		if errors.As(err, &plain) {
			return map[string]string{"status": "http_fallback_required", "http_url": plain.HTTPURL, "https_url": plain.HTTPSURL, "reason": plain.Reason}, nil
		}
		if err != nil {
			return nil, err
		}
		return map[string]string{"status": "ready", "auth_url": authURL, "state": state}, nil
	case "complete_oidc_callback":
		return signedIn(h.account.CompleteLogin(ctx, a.Fort, a.Callback))
	case "finish_sign_in":
		return signedIn(h.account.FinishLogin(ctx, a.Fort, a.Discard))
	case "cancel_sign_in":
		h.account.CancelHeld(ctx, a.Fort)
		return nil, nil
	case "outbox_open", "outbox_put", "outbox_remove":
		return h.outbox(ctx, command, a.Fort, raw)
	case "outbox_waiting":
		n, err := h.db.OutboxWaiting(ctx, a.Fort)
		return map[string]int{"waiting": n}, err
	case "oidc_logout":
		waiting, err := h.account.Logout(ctx, a.Fort, a.Discard)
		return unsent(waiting), err
	case "cancel_oidc_loopback":
		h.account.CancelLogin()
		return nil, nil
	case "get_shell_preferences":
		p, err := h.db.ShellPreferences(ctx)
		return map[string]any{"preferences": p}, err
	case "set_shell_preferences":
		for k, v := range a.Changes {
			if k == "" || len(k) > maxPreferenceKey || v != nil && len(*v) > maxPreferenceValue {
				return nil, errors.New("this setting is too large")
			}
		}
		return nil, h.db.UpdateShellPreferences(ctx, a.Changes)
	case "open_external_url":
		u, err := url.Parse(strings.TrimSpace(a.URL))
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return nil, errors.New("only http(s) URLs can be opened")
		}
		if h.OpenURL == nil {
			return nil, errors.New("no browser")
		}
		return nil, h.OpenURL(u.String())
	}
	return nil, errors.New("unknown command")
}

// Theme is the shell's colour scheme, "dark" or "light", for a window with a page of its
// own. The main page writes it, so nothing else is passed on.
func (h *Host) Theme(ctx context.Context) string {
	if p, err := h.db.ShellPreferences(ctx); err == nil && p["wf-theme"] == "light" {
		return "light"
	}
	return "dark"
}
