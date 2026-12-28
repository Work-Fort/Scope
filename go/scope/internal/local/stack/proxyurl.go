// SPDX-License-Identifier: Apache-2.0

package stack

import (
	"fmt"
	"net/url"
	"strings"
)

// proxyURL is a URL written the way the Rust app's URL type writes it, so both
// apps push and show the same text: lower-case scheme and host, no default port,
// and `/` for an empty path. The user name and password are URL-encoded.
type proxyURL struct {
	scheme, user, password string
	// host includes the port. rest is the path and what follows; all that
	// follows the scheme when there is no host.
	host, rest string
}

var defaultPorts = map[string]string{"http": "80", "https": "443", "ws": "80", "wss": "443", "ftp": "21"}

func parseProxyURL(raw string) (proxyURL, bool) {
	raw = strings.TrimSpace(raw)
	scheme, after, found := strings.Cut(raw, "://")
	if !found {
		// `proxy.corp:3128` is a URL with the scheme `proxy.corp`. With an @ it is
		// rather a password without a scheme.
		p, err := url.Parse(raw)
		if err != nil || p.Scheme == "" || p.Opaque == "" || strings.Contains(raw, "@") {
			return proxyURL{}, false
		}
		if _, special := defaultPorts[p.Scheme]; special {
			return proxyURL{}, false
		}
		return proxyURL{scheme: p.Scheme, rest: raw[len(p.Scheme)+1:]}, true
	}
	end := strings.IndexAny(after, "/?#")
	if end < 0 {
		end = len(after)
	}
	authority, rest := after[:end], after[end:]
	var u proxyURL
	if i := strings.LastIndexByte(authority, '@'); i >= 0 {
		user, password, _ := strings.Cut(authority[:i], ":")
		u.user, u.password = encodeUserinfo(user), encodeUserinfo(password)
		authority = authority[i+1:]
	}
	p, err := url.Parse(scheme + "://" + authority + rest)
	if err != nil || p.Hostname() == "" {
		return proxyURL{}, false
	}
	u.scheme, u.host, u.rest = p.Scheme, strings.TrimSuffix(authority, ":"), rest
	if def, special := defaultPorts[u.scheme]; special {
		u.host = strings.TrimSuffix(strings.ToLower(u.host), ":"+def)
		if !strings.HasPrefix(u.rest, "/") {
			u.rest = "/" + u.rest
		}
	}
	return u, true
}

func (u proxyURL) hasCredentials() bool { return u.user != "" || u.password != "" }

func (u proxyURL) String() string {
	if u.host == "" {
		return u.scheme + ":" + u.rest
	}
	login := u.user
	if u.password != "" {
		login += ":" + u.password
	}
	if login != "" {
		login += "@"
	}
	return u.scheme + "://" + login + u.host + u.rest
}

// encodeUserinfo encodes what the URL standard's userinfo set names. A % stays,
// as in the Rust app: whoever types a password with one has to write %25.
func encodeUserinfo(s string) string {
	var b strings.Builder
	for i := range len(s) {
		if c := s[i]; c <= ' ' || c >= 0x7f || strings.IndexByte("\"#<>?`{}/:;=@[\\]^|", c) >= 0 {
			fmt.Fprintf(&b, "%%%02X", c)
		} else {
			b.WriteByte(c)
		}
	}
	return b.String()
}
