// SPDX-License-Identifier: Apache-2.0

package host

import (
	"context"
	"errors"
	"net/url"
	"strings"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

// What Local WorkFort, the fort on this computer, needs of the user's sign-ins. None
// of it is reachable for the page.

// SaveSignIn registers a fort for sign-in. A session is kept only for the same Pylon
// and issuer.
func (h *Host) SaveSignIn(ctx context.Context, fort, pylon, issuer, client, redirect string) error {
	pylon, issuer = strings.TrimRight(strings.TrimSpace(pylon), "/"), strings.TrimSpace(issuer)
	for _, address := range []string{pylon, issuer} {
		if u, err := url.Parse(address); err != nil || u.Scheme != "http" && u.Scheme != "https" || u.Host == "" {
			return errors.New("the fort has an invalid address")
		}
	}
	if fort == "" || strings.TrimSpace(client) == "" || strings.TrimSpace(redirect) == "" {
		return errors.New("the fort's sign-in is incomplete")
	}
	old, err := h.db.OIDCSession(ctx, fort)
	if err != nil {
		return err
	}
	s := domain.OIDCSession{FortName: fort, ServerURL: pylon, PylonURL: pylon}
	if old != nil && old.PylonURL == pylon && old.IssuerURL == issuer {
		s = *old
	}
	s.IssuerURL, s.ClientID, s.RedirectURI = issuer, strings.TrimSpace(client), strings.TrimSpace(redirect)
	if err := h.db.UpsertOIDCSession(ctx, s); err != nil {
		return err
	}
	h.account.Changed(fort)
	return nil
}

// ForgetSignIn deletes a fort's sign-in and what is known of its services.
func (h *Host) ForgetSignIn(ctx context.Context, fort string) error {
	err := h.db.DeleteOIDCSession(ctx, fort)
	h.account.Changed(fort)
	return err
}

// Bearer is a fresh token of fort's user. Its errors are for the user; name is what
// they call the fort.
func (h *Host) Bearer(ctx context.Context, fort, name string) (string, error) {
	token := h.account.Token(ctx, fort, nil)
	if token == "" {
		return "", errors.New("sign in to " + name + " first")
	}
	if h.Identity.ExpiresWithin(token, 0) {
		return "", errors.New("the " + name + " sign-in has expired; sign in again")
	}
	return token, nil
}

// SignedInForts are the names of the forts with a session.
func (h *Host) SignedInForts(ctx context.Context, among ...string) (out []string) {
	for _, fort := range among {
		if _, err := h.account.Session(ctx, fort, nil); err == nil {
			out = append(out, fort)
		}
	}
	return out
}

// HasService tells whether the main fort has a service.
func (h *Host) HasService(ctx context.Context, name string) bool {
	return h.server.HasService(ctx, name)
}

// RefreshServices looks for the main fort's services again, soon.
func (h *Host) RefreshServices() { h.server.Wake() }

// localFort is the name of the fort on this computer.
const localFort = "local"

// forts lists Local WorkFort next to the configured forts once the user set it up.
func (h *Host) forts(ctx context.Context) (any, error) {
	configured, err := h.db.ListForts(ctx)
	if err != nil {
		return nil, err
	}
	type entry struct {
		domain.Fort
		Direct bool `json:"direct,omitempty"`
	}
	out := []entry{}
	listed := map[string]bool{}
	for _, f := range configured {
		out = append(out, entry{Fort: f})
		listed[f.Name] = true
	}
	if s, err := h.db.OIDCSession(ctx, localFort); err != nil || s == nil {
		return out, err
	}
	for _, name := range []string{h.Fort, localFort} {
		if f, err := h.account.Fort(ctx, name); err == nil && !listed[name] {
			f.Local = true
			out = append(out, entry{Fort: f, Direct: true})
			listed[name] = true
		}
	}
	return out, nil
}
