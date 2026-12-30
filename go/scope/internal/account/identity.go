// SPDX-License-Identifier: Apache-2.0

package account

import (
	"context"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

// IdentityProvider signs users in to forts. Native wiring chooses it.
type IdentityProvider interface {
	// Begin looks the fort up and prepares a sign-in to it. allowHTTP: the user agreed to
	// plain http; without it, one that needs it is a *domain.HTTPConfirmation.
	Begin(ctx context.Context, fortURL, redirect string, allowHTTP bool) (domain.Login, error)
	// Code returns the code of a callback, once its state is l's.
	Code(l domain.Login, callback string) (string, error)
	// Exchange turns the code into tokens. secret is "" for public clients.
	Exchange(ctx context.Context, l domain.Login, code, secret string) (domain.Tokens, error)
	// Refresh gets new tokens. refused: the refresh token is no good any more.
	Refresh(ctx context.Context, issuer, clientID, refreshToken, secret string) (t domain.Tokens, refused bool, err error)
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
