// SPDX-License-Identifier: Apache-2.0

// Package wire decodes what peers send through the shared Work-Fort/Proto
// messages (snake_case ProtoJSON) and maps it onto Scope's own types, whose
// JSON towards web/shell stays the same.
package wire

import (
	"bytes"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"time"

	commonv1 "github.com/Work-Fort/Proto/gen/go/workfort/common/v1"
	flowv1 "github.com/Work-Fort/Proto/gen/go/workfort/flow/v1"
	pylonv1 "github.com/Work-Fort/Proto/gen/go/workfort/pylon/v1"
	sharkfinv1 "github.com/Work-Fort/Proto/gen/go/workfort/sharkfin/v1"
	protowire "github.com/Work-Fort/Proto/wire"
	"google.golang.org/protobuf/proto"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

// Object is a peer's JSON object before it is decoded into a message.
type Object map[string]any

// ParseObject reads a JSON object, keeping numbers exact.
func ParseObject(b []byte) (Object, error) {
	d := json.NewDecoder(bytes.NewReader(b))
	d.UseNumber()
	var v any
	if err := d.Decode(&v); err != nil {
		return nil, err
	}
	o, ok := v.(map[string]any)
	if !ok {
		return nil, errors.New("not a JSON object")
	}
	return o, nil
}

// Has reports whether key is there and not null.
func (o Object) Has(key string) bool { return o[key] != nil }

// String is the value of key when it is a string.
func (o Object) String(key string) string { s, _ := o[key].(string); return s }

// stripNulls: ProtoJSON treats null as "not set", but not inside maps and
// lists, and legacy peers send it. An opaque Struct keeps its nulls.
func stripNulls(v any) any {
	switch v := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(v))
		for k, x := range v {
			if x == nil {
				continue
			}
			if k != "metadata" && k != "knobs" {
				x = stripNulls(x)
			}
			out[k] = x
		}
		return out
	case []any:
		out := make([]any, len(v))
		for i, x := range v {
			out[i] = stripNulls(x)
		}
		return out
	}
	return v
}

func (o Object) into(m proto.Message) error {
	b, err := json.Marshal(stripNulls(map[string]any(o)))
	if err != nil {
		return err
	}
	return protowire.Unmarshal(b, m)
}

func decode(b []byte, m proto.Message) error {
	o, err := ParseObject(b)
	if err != nil {
		return err
	}
	return o.into(m)
}

func orNav(display string) string {
	if display == "" {
		return "nav"
	}
	return display
}

func list(v []string) []string {
	if v == nil {
		return []string{}
	}
	return v
}

func fromEntry(e *pylonv1.ServiceEntry) domain.TrackedService {
	s := domain.TrackedService{
		Name: e.Name, Label: e.Label, Route: e.Route, BaseURL: e.BaseUrl,
		UI: e.Ui, Connected: e.Connected, SetupMode: e.SetupMode, AdminOnly: e.AdminOnly,
		Display: orNav(e.Display), WSPaths: list(e.WsPaths), NotificationPath: e.NotificationPath,
		Version: e.Version, UIHash: e.UiHash, CommandsPath: e.CommandsPath,
		NotificationSounds: domain.SanitizeSounds(e.NotificationSounds),
		Capabilities:       e.Capabilities, CapabilityBasePaths: e.CapabilityBasePaths,
		Icon:      domain.SanitizeIcon(e.Icon),
		ProjectID: e.ProjectId, FromPylon: true,
	}
	if !s.Hosted() {
		s.EntityPrefixes = domain.SanitizeEntityPrefixes(e.EntityPrefixes)
	}
	if e.ProjectId != nil && strings.TrimSpace(e.GetRouteId()) != "" {
		s.RouteID = e.RouteId
	}
	return s
}

// ServiceFromManifest reads a GET /ui/health answer probed at baseURL; ui is
// whether the probe answered 200.
func ServiceFromManifest(body []byte, baseURL string, ui bool) (domain.TrackedService, error) {
	var m commonv1.ServiceManifest
	if err := decode(body, &m); err != nil {
		return domain.TrackedService{}, err
	}
	return domain.TrackedService{
		Name: m.Name, Label: m.Label, Route: m.Route, BaseURL: baseURL,
		UI: ui, Connected: true, SetupMode: m.SetupMode, AdminOnly: m.AdminOnly,
		Display: orNav(m.Display), WSPaths: list(m.WsPaths), NotificationPath: m.NotificationPath,
		Version: m.Version, UIHash: m.UiHash, CommandsPath: m.CommandsPath,
		NotificationSounds: domain.SanitizeSounds(m.NotificationSounds),
		Capabilities:       m.Capabilities, CapabilityBasePaths: m.CapabilityBasePaths,
		EntityPrefixes: domain.SanitizeEntityPrefixes(m.EntityPrefixes),
		Icon:           domain.SanitizeIcon(m.Icon),
	}, nil
}

// Services decodes Pylon's GET /api/services. An entry with a blank project_id
// is dropped: it is broken, and must not pass for a fort-wide service, which
// gets the user's token.
func Services(o Object) ([]domain.TrackedService, error) {
	var l pylonv1.ServiceList
	// Only the services: something else that is broken must not hide them.
	if err := (Object{"services": o["services"]}).into(&l); err != nil {
		return nil, err
	}
	out := []domain.TrackedService{}
	for _, e := range l.Services {
		if e.ProjectId != nil && strings.TrimSpace(*e.ProjectId) == "" {
			slog.Warn("ignoring service with a blank project_id", "service", e.Name)
			continue
		}
		out = append(out, fromEntry(e))
	}
	return out, nil
}

// TokenDefaults are the audience and the key address in Pylon's GET /api/services
// answer. Empty where it has none.
func TokenDefaults(o Object) domain.TokenDefaults {
	var l pylonv1.ServiceList
	if (Object{"oidc_audience": o["oidc_audience"], "oidc_jwks_url": o["oidc_jwks_url"]}).into(&l) != nil {
		return domain.TokenDefaults{}
	}
	return domain.TokenDefaults{Audience: strings.TrimSpace(l.OidcAudience), JWKSURL: strings.TrimSpace(l.OidcJwksUrl)}
}

// FortIcon is what Pylon's GET /api/services answer says about the fort's icon to
// whoever asked. nil for a Pylon that has no fort icons, or an unreadable one.
func FortIcon(o Object) *domain.FortIcon {
	var l pylonv1.ServiceList
	if !o.Has("fort_icon") || (Object{"fort_icon": o["fort_icon"]}).into(&l) != nil || l.FortIcon == nil {
		return nil
	}
	icon := &domain.FortIcon{CanEdit: l.FortIcon.CanEdit}
	icon.SHA256, icon.Sizes = l.FortIcon.GetSha256(), append([]uint32{}, l.FortIcon.Sizes...)
	return icon
}

// CeremonyOrigins turns Pylon's GET /api/services answer into the JSON of a
// ListCeremonyOriginsResponse. An error for anything but a service list.
func CeremonyOrigins(body []byte) ([]byte, error) {
	o, err := ParseObject(body)
	if err != nil {
		return nil, err
	}
	if _, ok := o["passport_url"]; ok {
		return nil, errors.New("not a service list")
	}
	var l pylonv1.ServiceList
	if err := o.into(&l); err != nil {
		return nil, err
	}
	return protowire.Marshal(&pylonv1.ListCeremonyOriginsResponse{CeremonyOrigins: l.CeremonyOrigins})
}

// Discovery decodes Pylon's GET /api/discovery.
func Discovery(body []byte) (*pylonv1.DiscoveryResponse, error) {
	var d pylonv1.DiscoveryResponse
	if err := decode(body, &d); err != nil {
		return nil, err
	}
	if d.Oidc == nil {
		return nil, errors.New("missing field `oidc`")
	}
	return &d, nil
}

// CreatedSession decodes Sharkfin's POST /api/v1/auth/session answer. The error
// never quotes the body: it holds the session token.
func CreatedSession(body []byte) (*sharkfinv1.CreateSessionResponse, error) {
	var r sharkfinv1.CreateSessionResponse
	if decode(body, &r) != nil {
		return nil, errors.New("not a CreateSessionResponse")
	}
	if r.Token == "" {
		return nil, errors.New("missing field `token`")
	}
	return &r, nil
}

// SessionStatus decodes Sharkfin's GET /api/v1/auth/session answer.
func SessionStatus(body []byte) (*sharkfinv1.GetSessionResponse, error) {
	var r sharkfinv1.GetSessionResponse
	return &r, decode(body, &r)
}

// Identity is the JSON scope-core stores for a session identity: every scalar
// key is there, null when the peer left it out.
func Identity(i *sharkfinv1.SessionIdentity) string {
	if i == nil {
		return ""
	}
	set := func(s string) *string {
		if s == "" {
			return nil
		}
		return &s
	}
	b, _ := json.Marshal(struct {
		ID          *string  `json:"id"`
		Username    *string  `json:"username"`
		DisplayName *string  `json:"display_name"`
		Type        *string  `json:"type"`
		Sub         *string  `json:"sub"`
		Email       *string  `json:"email"`
		Name        *string  `json:"name"`
		Role        *string  `json:"role"`
		Groups      []string `json:"groups"`
	}{ID: set(i.Id), Username: set(i.Username), DisplayName: set(i.DisplayName), Type: set(i.Type), Role: set(i.Role), Groups: list(i.Groups)})
	return string(b)
}

func (o Object) numberToString(key string) {
	if n, ok := o[key].(json.Number); ok {
		o[key] = n.String()
	}
}

// Notification decodes a workfort.common.v1.Notification frame. Sharkfin sends
// numeric IDs, and one bad timestamp must not reject the whole notification.
func Notification(o Object) (*commonv1.Notification, error) {
	o.numberToString("id")
	if o.Has("sent_at") {
		if _, err := time.Parse(time.RFC3339Nano, o.String("sent_at")); err != nil {
			delete(o, "sent_at")
		}
	}
	if _, ok := o["metadata"].(map[string]any); !ok {
		delete(o, "metadata")
	}
	var n commonv1.Notification
	return &n, o.into(&n)
}

// Dismissed decodes a workfort.common.v1.NotificationDismissed frame.
func Dismissed(o Object) (*commonv1.NotificationDismissed, error) {
	o.numberToString("up_to_id")
	var d commonv1.NotificationDismissed
	return &d, o.into(&d)
}

// BadgeCount is the count of a workfort.flow.v1.NotificationBadge frame; false
// for a missing, negative or fractional one.
func BadgeCount(o Object) (uint64, bool) {
	var b flowv1.NotificationBadge
	if o.into(&b) != nil || b.Count == nil || *b.Count < 0 {
		return 0, false
	}
	return uint64(*b.Count), true
}

// Keepalive is a workfort.flow.v1.NotificationKeepalive frame: ping or pong.
func Keepalive(kind string) []byte {
	b, _ := protowire.Marshal(&flowv1.NotificationKeepalive{Type: kind})
	return b
}
