// SPDX-License-Identifier: Apache-2.0

package notify

import (
	"net/url"
	"strconv"
	"strings"
)

type source struct {
	channel, uuid string
	id            *int64
}

// resolveRoute turns a chat notification's route into the shell's form,
// /chat?channel=<uuid-or-name>&message_id=<id>. Sharkfin sends its own web
// routes or none. A route that already names a message (message_id or seq) gets
// no second target. Other services' routes pass through.
func resolveRoute(service string, route *string, src source) *string {
	raw := ""
	if route != nil {
		raw = strings.TrimSpace(*route)
	}
	if s := strings.ToLower(strings.TrimSpace(service)); s != "sharkfin" && s != "chat" {
		if raw == "" {
			return nil
		}
		return &raw
	}
	channel := strings.TrimSpace(src.uuid)
	if channel == "" {
		channel = strings.TrimSpace(src.channel)
	}
	if raw == "" {
		if channel == "" {
			return nil
		}
		return chatRoute(channel, nil, src.id)
	}
	if !strings.HasPrefix(raw, "/") {
		raw = "/" + raw
	}
	u, err := url.Parse("http://route.invalid" + raw)
	if err != nil {
		return &raw
	}
	path := strings.TrimRight(u.EscapedPath(), "/")
	query := pairs(u.RawQuery)

	if c, seq, ok := permalink(path); ok {
		if seq != "" && !has(query, "seq") {
			query = append(query, [2]string{"seq", seq})
		}
		return chatRoute(c, query, src.id)
	}
	slug := ""
	for _, prefix := range []string{"/chat/", "/channels/"} {
		if rest, ok := strings.CutPrefix(path, prefix); ok {
			slug = unescape(strings.Trim(rest, "/"))
			break
		}
	}
	chat := path == "/chat" || path == "/channels" || slug != ""
	if !chat && !(path == "" && (channel != "" || has(query, "channel"))) {
		return &raw
	}
	if slug != "" {
		channel = slug
	}
	return chatRoute(channel, query, src.id)
}

// permalink splits /c/<channel>[/<seq>], also below /chat.
func permalink(path string) (channel, seq string, ok bool) {
	rest, ok := strings.CutPrefix(strings.TrimPrefix(path, "/chat"), "/c/")
	if !ok {
		return "", "", false
	}
	parts := strings.Split(rest, "/")
	if parts[0] == "" || len(parts) > 2 || len(parts) == 2 && parts[1] == "" {
		return "", "", false
	}
	if len(parts) == 2 {
		seq = unescape(parts[1])
	}
	return unescape(parts[0]), seq, true
}

func unescape(s string) string {
	if v, err := url.QueryUnescape(s); err == nil {
		return v
	}
	return s
}

// pairs keeps the order of a query, which url.Values loses.
func pairs(query string) (out [][2]string) {
	for _, p := range strings.Split(query, "&") {
		if p != "" {
			k, v, _ := strings.Cut(p, "=")
			out = append(out, [2]string{unescape(k), unescape(v)})
		}
	}
	return out
}

func has(q [][2]string, key string) bool {
	for _, p := range q {
		if p[0] == key {
			return true
		}
	}
	return false
}

func chatRoute(channel string, q [][2]string, id *int64) *string {
	for i := range q {
		if q[i][0] == "messageId" {
			q[i][0] = "message_id"
		}
	}
	if channel != "" && !has(q, "channel") {
		q = append(q, [2]string{"channel", channel})
	}
	if id != nil && *id > 0 && !has(q, "seq") && !has(q, "message_id") {
		q = append(q, [2]string{"message_id", strconv.FormatInt(*id, 10)})
	}
	out := "/chat"
	for i, p := range q {
		sep := "&"
		if i == 0 {
			sep = "?"
		}
		out += sep + url.QueryEscape(p[0]) + "=" + url.QueryEscape(p[1])
	}
	return &out
}
