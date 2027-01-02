// SPDX-License-Identifier: Apache-2.0

package account

import (
	"cmp"
	"context"
	"encoding/base64"
	"encoding/json"
	"strings"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

// Owner is who a fort's outbox belongs to, from the stored sign-in alone: also while the
// session is expired or the fort is down. It is "" when the user signed out. known is
// false when the fort never had a sign-in.
func (a *Account) Owner(ctx context.Context, fort string) (owner string, known bool, err error) {
	s, err := a.store.OIDCSession(ctx, fort)
	if err != nil || s == nil {
		return "", false, err
	}
	return ownerSub(s), true, nil
}

// ownerSub names the account of a sign-in. Whatever replaces the token or the identity of
// a stored one keeps the name it had, as the next token may not say who it is for.
func ownerSub(s *domain.OIDCSession) string {
	if s.OwnerSub != "" {
		return s.OwnerSub
	}
	// The provider gave us this token itself, so its signature needs no check.
	if parts := strings.Split(s.OIDCToken, "."); len(parts) == 3 {
		var claims struct{ Iss, Sub string }
		raw, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(parts[1], "="))
		if err == nil && json.Unmarshal(raw, &claims) == nil && strings.TrimSpace(claims.Sub) != "" {
			return "oidc " + cmp.Or(claims.Iss, s.IssuerURL) + " " + claims.Sub
		}
	}
	var who struct{ ID, Username string }
	json.Unmarshal([]byte(s.IdentityJSON), &who) // empty when unreadable
	if id := cmp.Or(who.ID, who.Username); id != "" {
		return "service " + s.ServerURL + " " + id
	}
	return ""
}
