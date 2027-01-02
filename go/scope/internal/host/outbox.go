// SPDX-License-Identifier: Apache-2.0

package host

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

// The outbox of the fort that the app shows: see domain.Outbox. The page names a service,
// which only keeps the services' items and limits apart: all their UIs share the page, so
// it proves nothing. It can't name a user.

var outboxCommands = []string{"outbox_open", "outbox_put", "outbox_remove", "outbox_waiting", "finish_sign_in", "cancel_sign_in"}

var (
	outboxService = regexp.MustCompile(`^[a-z][a-z0-9-]{0,62}$`)
	outboxID      = regexp.MustCompile(`^[!-~]{1,128}$`)
)

// localOwner is the one user of a fort without sign-in.
const localOwner = "local"

// outboxOwner is "" when nobody is signed in.
func (h *Host) outboxOwner(ctx context.Context, fort string) (string, error) {
	owner, known, err := h.account.Owner(ctx, fort)
	if known || err != nil {
		return owner, err
	}
	f, err := h.db.GetFort(ctx, fort)
	if errors.Is(err, domain.ErrNotFound) {
		return "", nil
	}
	if err == nil && f.Local {
		owner = localOwner
	}
	return owner, err
}

type outboxArgs struct {
	Service string          `json:"service"`
	Epoch   int64           `json:"epoch"`
	ID      string          `json:"id"`
	Payload json.RawMessage `json:"payload"`
}

// outboxAnswer: every status but "ok" means that nothing changed.
type outboxAnswer struct {
	Status string              `json:"status"`
	Epoch  int64               `json:"epoch"`
	Items  []domain.OutboxItem `json:"items,omitempty"`
}

func (h *Host) outbox(ctx context.Context, command, fort string, raw json.RawMessage) (any, error) {
	var a outboxArgs
	if json.Unmarshal(raw, &a) != nil || !outboxService.MatchString(a.Service) {
		return nil, errors.New("invalid arguments")
	}
	if fort != h.Main() {
		return nil, errors.New("the app shows another fort now")
	}
	owner, err := h.outboxOwner(ctx, fort)
	if err != nil {
		return nil, err
	}
	if owner == "" {
		return outboxAnswer{Status: "signed_out"}, nil
	}
	o := domain.Outbox{Fort: fort, Owner: owner, Service: a.Service, Epoch: a.Epoch}
	if command == "outbox_open" {
		epoch, items, err := h.db.OpenOutbox(ctx, o)
		return outboxAnswer{Status: "ok", Epoch: epoch, Items: items}, err
	}
	if !outboxID.MatchString(a.ID) {
		return nil, errors.New("invalid arguments")
	}
	if command == "outbox_put" {
		var payload bytes.Buffer
		if json.Compact(&payload, a.Payload) != nil || payload.Len() == 0 {
			return nil, errors.New("invalid arguments")
		}
		err = h.db.PutOutboxItem(ctx, o, domain.OutboxItem{ID: a.ID, Payload: payload.Bytes(), CreatedAt: domain.Time{Time: time.Now().UTC()}})
	} else {
		err = h.db.RemoveOutboxItem(ctx, o, a.ID)
	}
	answer := outboxAnswer{Status: "ok", Epoch: a.Epoch}
	switch {
	case errors.Is(err, domain.ErrOutboxStale):
		answer.Status = "stale"
	case errors.Is(err, domain.ErrOutboxFull):
		answer.Status = "full"
	case errors.Is(err, domain.ErrOutboxTooLarge):
		answer.Status = "too_large"
	case errors.Is(err, domain.ErrOutboxConflict):
		answer.Status = "conflict"
	case err != nil:
		return nil, err
	}
	return answer, nil
}

// signedIn is the page's answer to a sign-in, also to one that waits for the user.
func signedIn(s *domain.OIDCSession, err error) (any, error) {
	var other *domain.OtherAccount
	if errors.As(err, &other) {
		return map[string]any{"status": "other_account", "waiting": other.Waiting}, nil
	}
	return viewOf(s), err
}

// unsent is the page's answer when the user has to agree first, else nil.
func unsent(waiting int) any {
	if waiting == 0 {
		return nil
	}
	return map[string]int{"waiting": waiting}
}
