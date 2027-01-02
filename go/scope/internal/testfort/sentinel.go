// SPDX-License-Identifier: Apache-2.0

package testfort

import (
	"encoding/base64"
	"encoding/json"
	"io"
	"maps"
	"net/http"
	"slices"
	"strings"
	"time"
)

// Sentinel is the part of the fort's device service that apps report to, after
// workfort/sentinel/v1/connected_client.proto: POST and GET /v1/connected-clients.
// Only a fort with On has it.
type Sentinel struct {
	On bool
	// Readers may read the clients of everybody (devices:read), by the subject of their login.
	Readers []string
	// Fail is the status of every answer, unless it is 0.
	Fail int

	clients map[[2]string]map[string]any // user and client_id
	// Requests are those that came, as "POST /v1/connected-clients".
	Requests []string
}

// reportFields are all that a report may have. Anything else is refused, such as a user, a
// time of its own, or something that only an enrolled device has.
var reportFields = []string{"client_id", "client_platform", "client_version", "os_version", "install_channel", "version_currency", "version_checked_at"}

// subject is who a token is for. The fort gave it out, so nobody checks it again.
func subject(token string) string {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return ""
	}
	b, _ := base64.RawURLEncoding.DecodeString(parts[1])
	var claims struct{ Sub string }
	json.Unmarshal(b, &claims)
	return claims.Sub
}

func (f *Fort) sentinel(w http.ResponseWriter, r *http.Request) {
	path := strings.TrimPrefix(r.URL.Path, "/sentinel")
	token := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	body, _ := io.ReadAll(r.Body)
	f.mu.Lock()
	defer f.mu.Unlock()
	s := &f.Sentinel
	s.Requests = append(s.Requests, r.Method+" "+path)
	user := subject(token)
	refuse := func(status int, code string) {
		w.WriteHeader(status)
		send(w, map[string]any{"code": code})
	}
	switch {
	case !s.On || path != "/v1/connected-clients":
		refuse(http.StatusNotFound, "not_found")
	case s.Fail != 0:
		refuse(s.Fail, "failed")
	case !f.sessions[token] || user == "":
		refuse(http.StatusUnauthorized, "unauthenticated")
	case r.Method == http.MethodPost:
		var in map[string]any
		if json.Unmarshal(body, &in) != nil {
			refuse(http.StatusBadRequest, "invalid_request")
			return
		}
		for name := range in {
			if !slices.Contains(reportFields, name) {
				refuse(http.StatusBadRequest, "invalid_request")
				return
			}
		}
		id, _ := in["client_id"].(string)
		if raw, err := base64.RawURLEncoding.DecodeString(id); err != nil || len(raw) < 16 || in["client_platform"] == nil || in["client_version"] == nil {
			refuse(http.StatusBadRequest, "invalid_request")
			return
		}
		in["user_id"], in["last_seen_at"] = user, time.Now().UTC().Format(time.RFC3339Nano)
		if s.clients == nil {
			s.clients = map[[2]string]map[string]any{}
		}
		s.clients[[2]string{user, id}] = in
		send(w, map[string]any{"client": in})
	case r.Method == http.MethodGet:
		whose, all := r.URL.Query().Get("user_id"), slices.Contains(s.Readers, user)
		if whose != "" && whose != user && !all {
			refuse(http.StatusForbidden, "permission_denied")
			return
		}
		found := []any{}
		for _, key := range slices.SortedFunc(maps.Keys(s.clients), func(a, b [2]string) int { return slices.Compare(a[:], b[:]) }) {
			if key[0] == whose || whose == "" && (all || key[0] == user) {
				found = append(found, s.clients[key])
			}
		}
		send(w, map[string]any{"clients": found})
	default:
		refuse(http.StatusMethodNotAllowed, "invalid_request")
	}
}
