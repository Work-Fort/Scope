// SPDX-License-Identifier: Apache-2.0

package providersignin

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// OpenAI's side of a sign-in: a public OAuth client with PKCE.
// https://developers.openai.com/siwc/token-sharing-open-source/sign-in
const (
	// dynamicClient is the client ID of a first sign-in. The callback has the real one.
	dynamicClient = "dynamic_agent_client"
	agentName     = "WorkFort"
	resource      = "https://api.openai.com/v1"
	planScope     = "chatgpt.tokens.use.direct"
	scopes        = "openid profile email offline_access resource.invoke " + planScope
	maxAnswer     = 64 << 10
	// leeway is for clocks that differ a little.
	leeway = time.Minute
)

var (
	errOpenAI     = errors.New("The app can't reach OpenAI. Check your internet connection, then try again.")
	errUnexpected = errors.New("OpenAI's answer wasn't what the app expected. Try again.")
	errUnverified = errors.New("The app couldn't verify that this sign-in comes from OpenAI. Try again.")
)

// openAI is where the provider is. Its client follows no redirect: a code or a
// verifier must not travel to another address.
type openAI struct {
	http   *http.Client
	issuer string
}

type pkce struct{ verifier, challenge, state, nonce string }

func newPKCE() pkce {
	random := func() string {
		b := make([]byte, 32)
		rand.Read(b) // never fails
		return base64.RawURLEncoding.EncodeToString(b)
	}
	v := random()
	sum := sha256.Sum256([]byte(v))
	return pkce{v, base64.RawURLEncoding.EncodeToString(sum[:]), random(), random()}
}

// tokens is the token endpoint's answer. Never print it.
type tokens struct {
	AccessToken       string          `json:"access_token"`
	RefreshToken      string          `json:"refresh_token"`
	IDToken           string          `json:"id_token"`
	Scope             string          `json:"scope"`
	ExpiresIn         uint32          `json:"expires_in"`
	EarliestRefreshAt json.RawMessage `json:"earliest_refresh_at"`
}

// complete: everything the receiver needs is there, with the plan's permission.
func (t *tokens) complete() error {
	if !slices.Contains(strings.Fields(t.Scope), planScope) {
		return errors.New("Permission to use the ChatGPT plan wasn't given.")
	}
	if t.AccessToken == "" || t.RefreshToken == "" || t.ExpiresIn == 0 {
		return errUnexpected
	}
	return nil
}

// earliestRefresh reads Unix seconds and RFC 3339, as OpenAI doesn't document the
// format. Anything else counts as missing.
func (t *tokens) earliestRefresh() *time.Time {
	var at time.Time
	if seconds, err := strconv.ParseInt(string(t.EarliestRefreshAt), 10, 64); err == nil {
		at = time.Unix(seconds, 0).UTC()
	} else if json.Unmarshal(t.EarliestRefreshAt, &at) != nil || at.IsZero() {
		return nil
	}
	if at.Year() < 1 || at.Year() > 9999 { // not a date in JSON
		return nil
	}
	return &at
}

func (o openAI) authorizeURL(r *wire.SignInRequest, redirect string, k pkce) string {
	q := url.Values{"client_id": {r.ClientID}, "ext_agent_host_id": {r.HostID}, "response_type": {"code"}, "redirect_uri": {redirect},
		"scope": {scopes}, "resource": {resource}, "state": {k.state}, "nonce": {k.nonce},
		"code_challenge_method": {"S256"}, "code_challenge": {k.challenge}}
	if r.ClientID == "" {
		q.Set("client_id", dynamicClient)
		q.Set("agent_name_hint", agentName)
	}
	return o.issuer + "/api/accounts/authorize?" + q.Encode()
}

// readCallback returns the code and the client ID to exchange it with. The listener
// has checked the state. known is the client ID of an earlier sign-in, or "".
func (o openAI) readCallback(q url.Values, known string) (code, client string, err error) {
	// RFC 9207: an answer that names its sender must name the right one.
	if iss := q.Get("iss"); iss != "" && iss != o.issuer {
		return "", "", errUnverified
	}
	if e := q.Get("error"); e == "access_denied" {
		return "", "", errors.New("The sign-in was declined in ChatGPT.")
	} else if e != "" {
		return "", "", refused(e)
	}
	client = q.Get("client_id")
	switch {
	case known != "" && client != "" && client != known:
		return "", "", errors.New("ChatGPT answered for a different registration than this account's. Try again.")
	case known != "":
		client = known
	case client == "" || client == dynamicClient:
		return "", "", errors.New("ChatGPT didn't finish registering WorkFort. Try again.")
	}
	if code = q.Get("code"); code == "" {
		return "", "", errUnexpected
	}
	return code, client, nil
}

// do sends a request and reads the limited answer.
func (o openAI) do(r *http.Request) (int, []byte, error) {
	resp, err := o.http.Do(r)
	if err != nil {
		var u *url.Error
		if errors.As(err, &u) {
			err = u.Err // without the address
		}
		slog.Warn("provider sign-in: OpenAI request failed", "error", err)
		return 0, nil, errOpenAI
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxAnswer+1))
	if err != nil {
		return 0, nil, errOpenAI
	}
	if len(b) > maxAnswer {
		return 0, nil, errUnexpected
	}
	return resp.StatusCode, b, nil
}

func (o openAI) exchange(ctx context.Context, code, client, redirect, verifier string) (*tokens, error) {
	form := url.Values{"grant_type": {"authorization_code"}, "client_id": {client}, "code": {code}, "code_verifier": {verifier},
		"redirect_uri": {redirect}, "resource": {resource}}
	r, err := http.NewRequestWithContext(ctx, http.MethodPost, o.issuer+"/api/accounts/oauth/token", strings.NewReader(form.Encode()))
	if err != nil {
		return nil, errUnexpected
	}
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	status, b, err := o.do(r)
	defer clear(b)
	if err != nil {
		return nil, err
	}
	if status < 200 || status > 299 {
		// Only the code: the rest of the answer is not for display or logs.
		var e struct{ Error string }
		if json.Unmarshal(b, &e) != nil || e.Error == "" {
			e.Error = strconv.Itoa(status)
		}
		return nil, refused(e.Error)
	}
	t := new(tokens)
	if json.Unmarshal(b, t) != nil { // its message could quote the answer
		return nil, errUnexpected
	}
	return t, nil
}

// checkIDToken checks signature, issuer, audience, expiry and nonce, and returns the subject.
func (o openAI) checkIDToken(ctx context.Context, token, client, nonce string, now time.Time) (subject string, err error) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return "", errUnverified
	}
	part := func(i int, into any) bool {
		b, err := base64.RawURLEncoding.DecodeString(parts[i])
		return err == nil && json.Unmarshal(b, into) == nil
	}
	var head struct{ Alg, Kid string }
	signature, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || !part(0, &head) || head.Alg != "RS256" || head.Kid == "" {
		return "", errUnverified
	}
	r, err := http.NewRequestWithContext(ctx, http.MethodGet, o.issuer+"/.well-known/jwks.json", nil)
	if err != nil {
		return "", errUnexpected
	}
	status, b, err := o.do(r)
	if err != nil {
		return "", err
	}
	if status != http.StatusOK {
		return "", errOpenAI
	}
	var set struct {
		Keys []struct{ Kid, Kty, N, E string }
	}
	if json.Unmarshal(b, &set) != nil {
		return "", errUnexpected
	}
	sum := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	signed := false
	for _, k := range set.Keys {
		n, nerr := base64.RawURLEncoding.DecodeString(k.N)
		e, eerr := base64.RawURLEncoding.DecodeString(k.E)
		if k.Kid != head.Kid || k.Kty != "RSA" || nerr != nil || eerr != nil || len(e) == 0 || len(e) > 4 {
			continue
		}
		key := &rsa.PublicKey{N: new(big.Int).SetBytes(n), E: int(new(big.Int).SetBytes(e).Int64())}
		if key.N.BitLen() >= 2048 && rsa.VerifyPKCS1v15(key, crypto.SHA256, sum[:], signature) == nil {
			signed = true
			break
		}
	}
	var claims struct {
		Iss, Sub, Nonce string
		Aud             audience
		Exp             float64
	}
	if !signed || !part(1, &claims) || claims.Iss != o.issuer || !slices.Contains(claims.Aud, client) || claims.Sub == "" ||
		claims.Nonce != nonce || float64(now.Add(-leeway).Unix()) >= claims.Exp {
		slog.Warn("provider sign-in: ID token refused")
		return "", errUnverified
	}
	return claims.Sub, nil
}

// audience is one name or a list.
type audience []string

func (a *audience) UnmarshalJSON(b []byte) error {
	var one string
	if json.Unmarshal(b, &one) == nil {
		*a = audience{one}
		return nil
	}
	return json.Unmarshal(b, (*[]string)(a))
}

var errorCode = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// refused shows an error code from OpenAI, if it looks like one.
func refused(code string) error {
	if errorCode.MatchString(code) {
		return errors.New("OpenAI refused the sign-in (" + code + "). Try again.")
	}
	return errors.New("OpenAI refused the sign-in. Try again.")
}
