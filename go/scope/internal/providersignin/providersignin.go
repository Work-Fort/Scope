// SPDX-License-Identifier: Apache-2.0

// Package providersignin signs an agent account in to ChatGPT, as documented in
// docs/frontend/provider-sign-in.md. The app keeps nothing:
//
//  1. Read the open request from Hive. It names the receiver's public key.
//  2. Sign in to ChatGPT in the system's browser, with a loopback redirect.
//  3. Check the result, encrypt it for that key, and post it to Hive.
//
// Tokens never reach the page, an event, a log line, an error or the disk. The app
// trusts Hive to pass on the receiver's real public key.
package providersignin

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"filippo.io/age"

	"github.com/Work-Fort/Scope/go/scope/internal/netx"
	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// Commands are the page's commands that Invoke answers.
var Commands = []string{"start_provider_sign_in", "cancel_provider_sign_in"}

const (
	provider = "openai-chatgpt"
	// browserLimit is how long the user has to finish in the browser.
	browserLimit = 10 * time.Minute
	// deliverLimit is for the last request, which can't be cancelled.
	deliverLimit = time.Minute
	// maxSealed is Hive's limit for an encrypted sign-in.
	maxSealed = 64 << 10
)

// These errors are sentences for the user.
var (
	errExpired     = errors.New("The sign-in request from Teams has expired. Wait for a new one, then try again.")
	errHive        = errors.New("WorkFort can't reach Teams. Check that it's running and that you're connected, then try again.")
	errBadRequest  = errors.New("The sign-in request from Teams is incomplete. Update Teams and the WorkFort app, then try again.")
	errNotFinished = errors.New("The sign-in wasn't finished in the browser in time. Try again.")
)

// Options are the app's other parts.
type Options struct {
	// Hive asks the Hive of a fort as the user. body is JSON or nil.
	Hive func(ctx context.Context, fort, method, path string, body []byte) (status int, answer []byte, err error)
	// Browse opens the system's browser.
	Browse func(url string) error
	// CameBack is called at the end if the browser came back to the app.
	CameBack func()
}

// Result is what the page learns about a sign-in.
type Result struct {
	// Status is "delivered" (the receiver still has to collect it), "cancelled" or "failed".
	Status string `json:"status"`
	Reason string `json:"reason,omitempty"`
}

func failed(err error) Result { return Result{"failed", err.Error()} }

// Service runs one sign-in at a time.
type Service struct {
	o     Options
	ai    openAI
	now   func() time.Time
	limit time.Duration

	mu     sync.Mutex
	cancel context.CancelFunc // of the newest sign-in
}

func New(o Options) *Service {
	return &Service{o: o, ai: openAI{netx.Client(20 * time.Second), "https://auth.openai.com"}, now: time.Now, limit: browserLimit}
}

// Invoke answers a command of the page. ctx must outlive the page's request.
func (s *Service) Invoke(ctx context.Context, command string, args json.RawMessage) (any, error) {
	switch command {
	case "cancel_provider_sign_in":
		s.replace(nil)
		return nil, nil
	case "start_provider_sign_in":
		var a struct{ Fort, Provider, Account string }
		if err := json.Unmarshal(args, &a); err != nil {
			return nil, errors.New("invalid arguments")
		}
		if a.Provider != provider {
			return failed(errors.New("This version of the WorkFort app doesn't support that provider.")), nil
		}
		h, err := s.hive(a.Fort, a.Account)
		if err != nil {
			return failed(err), nil
		}
		ctx, cancel := context.WithCancel(ctx)
		defer cancel()
		s.replace(cancel)
		return s.signIn(ctx, h), nil
	}
	return nil, errors.New("unknown command")
}

// replace cancels the running sign-in for a new one or none. Cancelling one that
// has ended does nothing.
func (s *Service) replace(cancel context.CancelFunc) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.cancel != nil {
		s.cancel()
	}
	s.cancel = cancel
}

func (s *Service) signIn(ctx context.Context, h hive) (r Result) {
	var waiting *browser
	id, sealed, err := s.obtain(ctx, h, &waiting)
	switch {
	case ctx.Err() != nil:
		r = Result{Status: "cancelled"}
	case err != nil:
		r = failed(err)
	default:
		// Not cancellable from here on: Hive may already have the delivery.
		ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), deliverLimit)
		defer cancel()
		if err := h.deliver(ctx, id, sealed); err != nil {
			r = failed(err)
		} else {
			r = Result{Status: "delivered"}
		}
	}
	if waiting != nil {
		waiting.reply(page(r))
		s.o.CameBack()
	}
	return r
}

// page is the title and text that the browser shows at the end.
func page(r Result) (title, text string) {
	const back = "You can close this tab and go back to WorkFort."
	switch r.Status {
	case "delivered":
		return "You're signed in to ChatGPT", back
	case "cancelled":
		return "Sign-in cancelled", back
	}
	return "ChatGPT sign-in didn't work", r.Reason + " " + back
}

// obtain signs in and returns the request's ID with the encrypted result. waiting is
// set as soon as the browser is back and waiting for its page.
func (s *Service) obtain(ctx context.Context, h hive, waiting **browser) (id, sealed string, err error) {
	r, err := h.open(ctx)
	if err != nil {
		return "", "", err
	}
	l, err := listen()
	if err != nil {
		slog.Warn("provider sign-in: can't listen on 127.0.0.1", "error", err)
		return "", "", errors.New("The app couldn't prepare for the answer from the browser. Try again.")
	}
	defer l.close()
	k := newPKCE()
	l.expect(k.state)
	// The error may quote the address, so it isn't passed on.
	if s.o.Browse(s.ai.authorizeURL(r, l.redirect, k)) != nil {
		return "", "", errors.New("The app couldn't open your browser.")
	}
	limit := time.NewTimer(min(s.limit, r.ExpiresAt.Sub(s.now())))
	defer limit.Stop()
	var callback url.Values
	select {
	case b := <-l.back:
		*waiting, callback = b, b.query
	case <-limit.C:
		return "", "", errNotFinished
	case <-ctx.Done():
		return "", "", ctx.Err()
	}

	code, client, err := s.ai.readCallback(callback, r.ClientID)
	if err != nil {
		return "", "", err
	}
	if err := h.fresh(r); err != nil {
		return "", "", err
	}
	received := s.now()
	t, err := s.ai.exchange(ctx, code, client, l.redirect, k.verifier)
	if err != nil {
		return "", "", err
	}
	subject, err := s.ai.checkIDToken(ctx, t.IDToken, client, k.nonce, s.now())
	if err != nil {
		return "", "", err
	}
	if r.Subject != "" && r.Subject != subject {
		return "", "", errors.New("This is a different ChatGPT account. To use it, add a new account in Teams.")
	}
	if err := t.complete(); err != nil {
		return "", "", err
	}
	if err := h.fresh(r); err != nil {
		return "", "", err
	}
	sealed, err = seal(r, client, t, received)
	return r.RequestID, sealed, err
}

// content is what the receiver finds in the encrypted file (version 1).
type content struct {
	Version           int        `json:"version"`
	RequestID         string     `json:"request_id"`
	AccountID         string     `json:"account_id"`
	HostID            string     `json:"host_id"`
	ClientID          string     `json:"client_id"`
	AccessToken       string     `json:"access_token"`
	RefreshToken      string     `json:"refresh_token"`
	IDToken           string     `json:"id_token"`
	Scope             string     `json:"scope"`
	ExpiresAt         time.Time  `json:"expires_at"`
	EarliestRefreshAt *time.Time `json:"earliest_refresh_at,omitempty"`
}

// seal encrypts the tokens for the request's key: a binary age file, as base64.
func seal(r *wire.SignInRequest, client string, t *tokens, received time.Time) (string, error) {
	key, err := age.ParseX25519Recipient(r.PublicKey)
	if err != nil {
		return "", errBadRequest
	}
	plain, err := json.Marshal(content{1, r.RequestID, r.AccountID, r.HostID, client, t.AccessToken, t.RefreshToken, t.IDToken,
		t.Scope, received.UTC().Truncate(time.Second).Add(time.Duration(t.ExpiresIn) * time.Second), t.earliestRefresh()})
	defer clear(plain)
	var out bytes.Buffer
	if err == nil {
		w, werr := age.Encrypt(&out, key)
		if err = werr; err == nil {
			_, werr = w.Write(plain)
			err = errors.Join(werr, w.Close())
		}
	}
	if err != nil {
		slog.Warn("provider sign-in: not encrypted") // the error could quote a value
		return "", errors.New("The app couldn't encrypt the sign-in, so it wasn't sent.")
	}
	return base64.StdEncoding.EncodeToString(out.Bytes()), nil
}

// hive is Hive's side of one account's sign-in, with the user's own access.
type hive struct {
	s                   *Service
	fort, account, path string
}

// hive checks the names: fort is the part of the page's address, still URL-encoded.
func (s *Service) hive(fort, account string) (hive, error) {
	dots := func(name string) bool { return name == "." || name == ".." }
	plain, err := url.PathUnescape(fort)
	if err != nil || plain == "" || dots(plain) || strings.ContainsAny(plain, `/\?#`) {
		return hive{}, errors.New("Open this account in WorkFort again, then retry.")
	}
	if account == "" || dots(account) {
		return hive{}, errors.New("Teams didn't say which account to sign in.")
	}
	return hive{s, plain, account, "/v1/catalog/accounts/" + url.PathEscape(account) + "/sign-in"}, nil
}

func (h hive) call(ctx context.Context, method, path string, body []byte) (int, []byte, error) {
	status, answer, err := h.s.o.Hive(ctx, h.fort, method, path, body)
	if err != nil {
		slog.Warn("provider sign-in: Hive is unreachable", "error", err)
		return 0, nil, errHive
	}
	return status, answer, nil
}

// open reads the open request, so that every problem shows before the browser opens.
func (h hive) open(ctx context.Context) (*wire.SignInRequest, error) {
	status, answer, err := h.call(ctx, http.MethodGet, h.path, nil)
	if err != nil {
		return nil, err
	}
	if status != http.StatusOK {
		return nil, h.refusal(status)
	}
	state, r, err := wire.SignInStatus(answer)
	switch {
	case err != nil:
		slog.Warn("provider sign-in: unreadable answer from Hive")
		return nil, errBadRequest
	case state == "waiting_for_receiver":
		return nil, errors.New("A sign-in for this account is already waiting to be picked up. Give it a moment. If nothing happens, try again in 10 minutes.")
	case r == nil:
		return nil, errors.New("Nothing is waiting for a sign-in for this account. Check that its sign-in keeper is running, then try again.")
	case r.Version != 0 && r.Version != 1:
		return nil, errors.New("This sign-in needs a newer WorkFort app. Update it, then try again.")
	case r.Version == 0, r.AccountID != h.account, r.RequestID == "", r.HostID == "", r.ExpiresAt.IsZero(), (r.ClientID == "") != (r.Subject == ""):
		return nil, errBadRequest
	}
	if _, err := age.ParseX25519Recipient(r.PublicKey); err != nil {
		return nil, errBadRequest
	}
	return r, h.fresh(r)
}

func (h hive) fresh(r *wire.SignInRequest) error {
	if h.s.now().Before(r.ExpiresAt) {
		return nil
	}
	return errExpired
}

func (h hive) deliver(ctx context.Context, id, sealed string) error {
	if len(sealed) > maxSealed {
		return errors.New("The sign-in is too large for Teams, so it wasn't sent.")
	}
	body, err := wire.SealedSignIn(id, sealed)
	if err != nil {
		return errBadRequest
	}
	status, _, err := h.call(ctx, http.MethodPost, h.path+"/sealed", body)
	switch {
	case err != nil:
		return err
	case status == http.StatusAccepted:
		return nil
	case status == http.StatusConflict:
		return errors.New("Teams no longer accepts this sign-in: its request was replaced or has expired, or another sign-in is already waiting to be picked up. Try again.")
	}
	return h.refusal(status)
}

func (h hive) refusal(status int) error {
	switch status {
	case http.StatusUnauthorized:
		return errors.New("Your WorkFort sign-in has ended. Sign in to WorkFort, then try again.")
	case http.StatusForbidden:
		return errors.New("You don't have permission to manage this account in Teams.")
	case http.StatusNotFound:
		return fmt.Errorf("Teams has no sign-in for an account named “%s”. Check the account, or update Teams.", h.account)
	case http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
		return errHive
	}
	return fmt.Errorf("Teams couldn't handle the sign-in (error %d). Try again later.", status)
}
