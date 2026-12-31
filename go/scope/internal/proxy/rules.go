// SPDX-License-Identifier: Apache-2.0

package proxy

import (
	"net/http"
	"net/url"
	"slices"
	"strings"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/httpx"
)

// sessionCookie is the one cookie the sign-in service gets. The provider's other
// cookie holds origin information that makes it reject the request.
const sessionCookie = domain.PasswordCookie + "="

var hopByHop = []string{"Connection", "Keep-Alive", "Proxy-Authenticate", "Proxy-Authorization",
	"Proxy-Connection", "Te", "Trailer", "Transfer-Encoding", "Upgrade"}

// dropHop removes the hop-by-hop headers (RFC 9110 §7.6.1), also those that
// Connection names.
func dropHop(h http.Header) {
	for _, v := range h.Values("Connection") {
		for _, name := range strings.Split(v, ",") {
			if name = strings.TrimSpace(name); name != "" {
				h.Del(name)
			}
		}
	}
	for _, name := range hopByHop {
		h.Del(name)
	}
}

// dropReserved removes the Set-Cookie headers that would replace one of Scope's own
// cookies. A browser stores "=name=value" without a name and sends it as name=value.
func dropReserved(h http.Header) {
	keep := slices.DeleteFunc(h.Values("Set-Cookie"), func(line string) bool {
		pair, _, _ := strings.Cut(line, ";")
		name, _, _ := strings.Cut(strings.TrimLeft(pair, "= \t"), "=")
		return domain.ReservedCookie(strings.TrimSpace(name))
	})
	if h.Del("Set-Cookie"); len(keep) > 0 {
		h["Set-Cookie"] = keep
	}
}

// outgoing is what a backend gets of the caller's headers: it sees Scope as its
// client, not the browser. Credentials are only ever the ones in t.
func outgoing(in http.Header, t domain.ProxyTarget, base *url.URL) http.Header {
	h := in.Clone()
	if h == nil {
		h = http.Header{}
	}
	dropHop(h)
	cookies := h.Values("Cookie")
	for name := range h {
		if strings.HasPrefix(name, "Sec-") && !(t.SignedMedia && name == "Sec-Fetch-Dest") {
			h.Del(name)
		}
	}
	// Expect is between the caller and this server, which has answered it.
	for _, name := range []string{"Host", "Referer", "Origin", "Authorization", "Cookie", "Expect", "Content-Length"} {
		h.Del(name)
	}
	if t.SessionCookie {
		var keep []string
		for _, line := range cookies {
			for _, c := range strings.Split(line, ";") {
				if c = strings.TrimSpace(c); strings.HasPrefix(c, sessionCookie) {
					keep = append(keep, c)
				}
			}
		}
		if len(keep) > 0 {
			h.Set("Cookie", strings.Join(keep, "; "))
		}
	}
	// The sign-in service checks the origin (CSRF).
	h.Set("Origin", base.Scheme+"://"+base.Host)
	if t.Bearer != "" {
		h.Set("Authorization", "Bearer "+t.Bearer)
	}
	if h.Get("User-Agent") == "" {
		h.Set("User-Agent", "") // none, rather than Go's
	}
	return h
}

// IsStreamingUpload: the body goes on as it arrives, without a cap; the backend
// has its own limit. True for Sharkfin attachments, binary and multipart types,
// and anything that declares more than httpx.MaxBuffered.
func IsStreamingUpload(r *http.Request, path string) bool {
	if r.Method != http.MethodPost && r.Method != http.MethodPut && r.Method != http.MethodPatch {
		return false
	}
	if rest, ok := strings.CutPrefix(path, "/api/v1/channels/"); ok {
		if ch, ok := strings.CutSuffix(rest, "/attachments"); ok && ch != "" && !strings.Contains(ch, "/") {
			return true
		}
	}
	mime, _, _ := strings.Cut(r.Header.Get("Content-Type"), ";")
	mime = strings.ToLower(strings.TrimSpace(mime))
	if mime == "application/octet-stream" || r.ContentLength > httpx.MaxBuffered {
		return true
	}
	for _, p := range []string{"multipart/", "audio/", "video/", "image/"} {
		if strings.HasPrefix(mime, p) {
			return true
		}
	}
	return false
}
