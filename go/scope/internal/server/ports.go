// SPDX-License-Identifier: Apache-2.0

package server

import (
	"context"
	"net/http"
	"time"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

// Ports are what the server needs of the world outside. Only cmd/ and the native
// entry point choose what is behind them. All are required.
type Ports struct {
	Proxy Proxy
	// NewDiscovery makes one fort's Discovery.
	NewDiscovery func() Discovery
	// Notifications reads streams into a store, which is one user's.
	Notifications func(domain.Store) Subscriber
	// CeremonyOrigins turns Pylon's service list into the answer to the shell's
	// question for the origins of hardware-key ceremonies.
	CeremonyOrigins func(serviceList []byte) ([]byte, error)
	// TokenSettings are the issuer of the tokens of the fort at fortURL and the address
	// of its keys, which an app on another server needs. keys is "" when the issuer
	// doesn't tell.
	TokenSettings func(ctx context.Context, fortURL string) (issuer, keys string, err error)
	// DismissMaintenanceNotice checks the shell's request to dismiss a notice, and is the
	// body for Pylon.
	DismissMaintenanceNotice func(request []byte) ([]byte, error)
	// PreviewRequest is the body with which Pylon opens a preview, and Preview reads the
	// answer. Without parentOrigin the preview is read through Pylon's relay.
	PreviewRequest func(ref, parentOrigin string) ([]byte, error)
	Preview        func(answer []byte) (domain.Preview, error)
}

// Previews shows one preview at a time in an app's page, on an origin of its own.
type Previews interface {
	Origin() string
	// Open serves the preview id with next until then, and ends the one before. The
	// launch address is a secret that works once.
	Open(id string, until time.Time, next http.Handler) (launch string, err error)
	// End ends the preview id, or with "" any, with all its connections.
	End(id string)
}

// Proxy passes requests on to a fort's services and its Pylon.
type Proxy interface {
	// Do sends a request with a buffered body. Close the answer's body.
	Do(ctx context.Context, method string, t domain.ProxyTarget, h http.Header, body []byte) (*http.Response, *domain.ProxyError)
	// Forward passes r on. It returns an error when the backend gave no answer; the
	// caller has one either way.
	Forward(w http.ResponseWriter, r *http.Request, t domain.ProxyTarget) *domain.ProxyError
	// WebSocket connects the caller to t until one side or r's context ends.
	WebSocket(w http.ResponseWriter, r *http.Request, t domain.ProxyTarget, service string)
	// Relay passes r and its answer on for a page that isn't trusted, WebSockets too,
	// until r's context ends. No cookie goes either way.
	Relay(w http.ResponseWriter, r *http.Request, t domain.ProxyTarget)
	// Dial connects native code itself to t.
	Dial(ctx context.Context, t domain.ProxyTarget) (*websocket.Conn, error)
}

// Discovery finds and holds one fort's services. The fort-wide ones are the same
// for every caller; what ForCaller gives is only ever for the token's user.
type Discovery interface {
	Services() []domain.TrackedService
	// ForCaller are the hosted services, the maintenance notices and the fort's icon (with
	// whether they may change it) for the token's user.
	ForCaller(ctx context.Context, f domain.Fort, token string) domain.CallerCatalog
	// Recheck: the next ForCaller for token asks Pylon again.
	Recheck(token string)
	// Icon is the fort's icon as of the last Refresh; nil: not known. Only for users
	// who are signed in.
	Icon() *domain.FortIconVersion
	// Refresh reads the services now. signIn comes with DiscoveryAuthRequired.
	Refresh(ctx context.Context, f domain.Fort, token string) (changed bool, outcome domain.DiscoveryOutcome, signIn string)
	// PreviewSource is the CSP source of the fort's previews that its Pylon declared, or "".
	PreviewSource() string
	// TokenDefaults are what the fort's Pylon said last that apps check its tokens with.
	TokenDefaults() domain.TokenDefaults
	// Clear forgets everything, on sign-out.
	Clear()
	// Errors counts failed refreshes.
	Errors() uint64
}

// Subscriber reads one connection of a service's notification stream until it or
// ctx ends, and returns the replay cursor to go on from.
type Subscriber interface {
	Subscribe(ctx context.Context, service, url string, o domain.Subscription, on func(domain.NotificationEvent)) (int64, error)
	// ApplyFrame stores one frame that native code received. nil: nothing to show.
	ApplyFrame(ctx context.Context, service string, frame []byte) *domain.NotificationEvent
}

// SessionVerifier asks a fort's sign-in service, at signIn, about a session
// cookie. Errors are domain.ErrSignedOut, or domain.ErrUnavailable when it can't
// tell.
type SessionVerifier interface {
	Session(ctx context.Context, signIn, cookie string) (userID, role string, err error)
	// Token exchanges the cookie for the user's token.
	Token(ctx context.Context, signIn, cookie string) (string, error)
	// SignOut ends the cookie's session. An error means that it may go on.
	SignOut(ctx context.Context, signIn, cookie string) error
}

// IdentityProvider signs browsers in to a fort with OpenID Connect. Its errors never
// hold a code or token.
type IdentityProvider interface {
	// Offered tells whether the fort at fortURL names a provider.
	Offered(ctx context.Context, fortURL string) (bool, error)
	// BeginBrowser prepares a sign-in with PKCE whose callback comes to redirect.
	BeginBrowser(ctx context.Context, fortURL, redirect string) (domain.Login, error)
	// Exchange turns l's code into tokens. secret is "": this is a public client.
	Exchange(ctx context.Context, l domain.Login, code, secret string) (domain.Tokens, error)
	// Subject is whose ID token this is, once it is from l's provider, for l's client
	// and current; with nonce also of this very attempt.
	Subject(l domain.Login, idToken string, nonce bool) (string, error)
	// RefreshBrowser gets new tokens from l's issuer, and sends the refresh token to no
	// other. refused: it is no good any more.
	RefreshBrowser(ctx context.Context, l domain.Login, refreshToken string) (t domain.Tokens, refused bool, err error)
	// Revoke ends a refresh token at the provider, if that can.
	Revoke(ctx context.Context, l domain.Login, refreshToken string) error
	// ExpiresWithin is false for a token that doesn't say.
	ExpiresWithin(token string, d time.Duration) bool

	// Services lists the fort's services for the tokens' user.
	Services(ctx context.Context, fortURL string, t domain.Tokens) ([]domain.TrackedService, error)
	// NewSession exchanges the tokens for a revocable Sharkfin session.
	NewSession(ctx context.Context, serverURL string, t domain.Tokens) (domain.SharkfinSession, error)
	// CheckSession: valid is false only when Sharkfin said so; else it's an error.
	CheckSession(ctx context.Context, serverURL, token string) (s domain.SharkfinSession, valid bool, err error)
	RevokeSession(ctx context.Context, serverURL, token string) error
}
