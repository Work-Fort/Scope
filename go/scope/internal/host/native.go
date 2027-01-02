// SPDX-License-Identifier: Apache-2.0

package host

import (
	"context"
	"encoding/json"
	"time"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/server"
)

// NotificationAuth is what native code needs to read the notification streams
// itself. It holds tokens: never give it to the page, and never log it.
type NotificationAuth struct {
	Fort string `json:"fort"`
	// Label is what the user calls the fort.
	Label string `json:"label"`
	// Account is the ID of the user at Sharkfin, or "" when it isn't known.
	Account string `json:"account"`
	// Server and Session are Sharkfin's.
	Server  string `json:"server_url"`
	Session string `json:"session_token"`
	// Token goes to Services.
	Token string `json:"oidc_token"`
	// Services is null while they aren't known: keep the earlier ones.
	Services []server.NotificationService `json:"services"`
	// Listed are the names of all services of the fort, also of those that don't answer now.
	Listed []string `json:"listed"`
}

func (NotificationAuth) String() string   { return "host.NotificationAuth{…}" }
func (NotificationAuth) GoString() string { return "host.NotificationAuth{…}" }

// NotificationAuth returns nil when the user is signed out of fort; "" is the main
// one. refused is a token that a service didn't take, or "": then it is replaced.
func (h *Host) NotificationAuth(ctx context.Context, fort, refused string) (*NotificationAuth, error) {
	if fort == "" {
		fort = h.Main() // once: the app can switch meanwhile
	}
	// An unreadable store is no sign-out.
	if s, err := h.db.OIDCSession(ctx, fort); err != nil || s == nil {
		return nil, err
	}
	if _, err := h.account.Session(ctx, fort, nil); err != nil {
		return nil, nil
	}
	if refused != "" {
		h.account.Refused(fort, refused, nil)
	}
	token := h.account.Token(ctx, fort, nil)
	services, listed := h.server.NotificationServices(ctx, fort), h.server.ServiceNames(ctx, fort)
	s, err := h.db.OIDCSession(ctx, fort) // after all that took time
	if err != nil || s == nil || s.SessionToken == "" {
		return nil, err
	}
	return &NotificationAuth{Fort: fort, Label: h.Label(ctx, fort), Account: accountID(s), Server: s.ServerURL, Session: s.SessionToken, Token: token, Services: services, Listed: listed}, nil
}

// NotificationAccount is one fort that the user is signed in to. It holds a token:
// see NotificationAuth.
type NotificationAccount struct {
	Fort    string `json:"fort"`
	Label   string `json:"label"` // what the user calls it
	Account string `json:"account"`
	Server  string `json:"server_url"`
	Session string `json:"session_token"`
	// Main is the fort that the app shows.
	Main bool `json:"main"`
	// PlainHTTP: files of this fort may be downloaded over plain http.
	PlainHTTP bool `json:"plain_http"`
}

func (NotificationAccount) String() string   { return "host.NotificationAccount{…}" }
func (NotificationAccount) GoString() string { return "host.NotificationAccount{…}" }

// NotificationAccounts are all forts that the user is signed in to, from the store
// alone. One that isn't in the list is signed out; an error says nothing.
func (h *Host) NotificationAccounts(ctx context.Context) ([]NotificationAccount, error) {
	sessions, err := h.db.OIDCSessions(ctx)
	if err != nil {
		return nil, err
	}
	out, main := []NotificationAccount{}, h.Main()
	for i := range sessions {
		s := &sessions[i]
		if _, err := h.account.Session(ctx, s.FortName, nil); err != nil || s.ServerURL == "" {
			continue // signed out, or expired: NotificationAuth sees it the same way
		}
		f, err := h.account.Fort(ctx, s.FortName)
		if err != nil {
			return nil, err
		}
		out = append(out, NotificationAccount{Fort: s.FortName, Label: h.Label(ctx, s.FortName), Account: accountID(s), Server: s.ServerURL, Session: s.SessionToken, Main: s.FortName == main, PlainHTTP: f.PlainHTTP()})
	}
	return out, nil
}

// SignIns are the forts that the user is signed in to, from the store alone. The value
// says as whom and where, for comparing only.
func (h *Host) SignIns(ctx context.Context) (map[string]string, error) {
	all, err := h.NotificationAccounts(ctx)
	out := map[string]string{}
	for _, a := range all {
		out[a.Fort] = a.Account + " " + a.Server
	}
	return out, err
}

// ClientID: see domain.Store.
func (h *Host) ClientID(ctx context.Context) (string, error) { return h.db.ClientID(ctx) }

// ServiceNames: see server.Server.
func (h *Host) ServiceNames(ctx context.Context, fort string) []string {
	return h.server.ServiceNames(ctx, fort)
}

// RenewSession replaces a Sharkfin session that fort refused: see account.Account.
func (h *Host) RenewSession(ctx context.Context, fort, refused string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, renewLimit)
	defer cancel()
	return h.account.RenewSession(ctx, fort, refused)
}

// renewLimit: a phone that was woken has only seconds.
const renewLimit = 8 * time.Second

func accountID(s *domain.OIDCSession) string {
	var who struct{ ID, Username string }
	json.Unmarshal([]byte(s.IdentityJSON), &who) // empty when unreadable
	if who.ID != "" {
		return who.ID
	}
	return who.Username
}

// ApplyFrame stores a frame of a stream of fort that native code reads, and shows it in
// the bell. Frames of one stream must come in their order. "" is the main fort.
func (h *Host) ApplyFrame(ctx context.Context, fort, service string, frame []byte) {
	h.server.ApplyFrame(ctx, fort, service, frame)
}

// MarkSourceRead: the user handled the notification of message id of fort's service.
func (h *Host) MarkSourceRead(ctx context.Context, fort, service string, id int64) error {
	return h.server.MarkSourceRead(ctx, fort, service, id)
}

// DownloadLink: see server.Server.
func (h *Host) DownloadLink(ctx context.Context, path string) (string, error) {
	return h.server.DownloadLink(ctx, path)
}

// PlainHTTPFile: see server.Server.
func (h *Host) PlainHTTPFile(ctx context.Context, path string) bool {
	return h.server.PlainHTTPFile(ctx, path)
}

// Call asks a service of the main fort as the user: see server.Server.
func (h *Host) Call(ctx context.Context, service, method, path string, body []byte) (status int, answer []byte, err error) {
	return h.server.Call(ctx, service, method, path, body)
}

// CallFort is Call for any of the user's forts.
func (h *Host) CallFort(ctx context.Context, fort, service, method, path string, body []byte) (status int, answer []byte, err error) {
	return h.server.CallFort(ctx, fort, service, method, path, body)
}

// Dial opens a WebSocket to a service of the main fort as the user.
func (h *Host) Dial(ctx context.Context, service, path string) (*websocket.Conn, error) {
	return h.server.Dial(ctx, service, path)
}

// KnownFort is what the app knows of a fort by itself.
type KnownFort struct {
	Name, Label string
	// Address is where its Pylon is, without a trailing slash.
	Address string
	// IdentityIssuer is who signs the user in, or "".
	IdentityIssuer string
	SignedIn       bool
}

// KnownForts are all forts with an address, by label. It asks none of them.
func (h *Host) KnownForts(ctx context.Context) ([]KnownFort, error) {
	all, err := h.list(ctx)
	out := []KnownFort{}
	for _, e := range all {
		if e.PylonURL() != "" {
			out = append(out, KnownFort{e.Name, e.Label, e.PylonURL(), e.OIDCIssuer, e.SignedIn})
		}
	}
	return out, err
}

// AskPylon: see server.Server.
func (h *Host) AskPylon(ctx context.Context, fort, path string, asUser bool) (server.PylonAnswer, error) {
	return h.server.AskPylon(ctx, fort, path, asUser)
}
