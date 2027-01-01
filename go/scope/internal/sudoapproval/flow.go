// SPDX-License-Identifier: Apache-2.0

package sudoapproval

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

// Port calls the fort's services as the signed-in user. Paths have no fort prefix.
type Port interface {
	Call(ctx context.Context, service, method, path string, body []byte) (status int, answer []byte, err error)
	Dial(ctx context.Context, service, path string) (*websocket.Conn, error)
}

const (
	flowService = "flow"
	// Items in one page of a list, and pages that are read.
	pageSize = 200
	maxPages = 5
)

// statusError is Flow's answer, other than success. Any other error of call: trying
// again may help.
type statusError int

func (e statusError) Error() string { return fmt.Sprintf("Workflows answered %d", int(e)) }

func isStatus(err error, status int) bool {
	var e statusError
	return errors.As(err, &e) && int(e) == status
}

func call(ctx context.Context, p Port, method, path string, body []byte) ([]byte, error) {
	if p == nil {
		return nil, errors.New("not signed in to a fort with Workflows")
	}
	status, answer, err := p.Call(ctx, flowService, method, path, body)
	if err != nil {
		return nil, err
	}
	if status < 200 || status > 299 {
		return nil, statusError(status)
	}
	return answer, nil
}

func decodeFlow(b []byte, into any) error {
	if err := decode(b, into); err != nil {
		return fmt.Errorf("unreadable answer of Workflows: %w", err)
	}
	return nil
}

// search reads the pages of a list of items, each item once: one may move between two
// pages.
func search(ctx context.Context, p Port, query string) ([]*itemRow, error) {
	var rows []*itemRow
	known := map[string]bool{}
	for page := range maxPages {
		path := fmt.Sprintf("/v1/items?%s&sort=created_desc&limit=%d&offset=%d", query, pageSize, page*pageSize)
		body, err := call(ctx, p, http.MethodGet, path, nil)
		if err != nil {
			return nil, err
		}
		var found itemRows
		if err := decodeFlow(body, &found); err != nil {
			return nil, err
		}
		for _, row := range found.Items {
			if !known[row.ID] {
				known[row.ID] = true
				rows = append(rows, row)
			}
		}
		if len(found.Items) < pageSize {
			break
		}
	}
	return rows, nil
}

// plain: the IDs in Flow's paths come from Flow, but still mustn't lead elsewhere.
func plain(id string) bool {
	return id != "" && !strings.ContainsFunc(id, func(c rune) bool {
		return !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_' || c == '-')
	})
}

func sameTime(a, b *time.Time) bool {
	return a == b || a != nil && b != nil && a.Equal(*b)
}
