// SPDX-License-Identifier: Apache-2.0

package proxy

import (
	"context"
	"io"
	"log"
	"log/slog"
	"net/http"
	"net/http/httputil"
	"strings"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/httpx"
)

// Relay passes r on to t as it is, a WebSocket with its subprotocols too, until r's
// context ends. It is for a page that Scope doesn't trust, such as a preview: that sees
// no cookie or token, and can set none.
func (p *Proxy) Relay(w http.ResponseWriter, r *http.Request, t domain.ProxyTarget) {
	u, err := targetURL(t)
	if err != nil {
		httpx.Refuse(w, http.StatusBadGateway, err.Error())
		return
	}
	rp := &httputil.ReverseProxy{
		Transport:     p.stream,
		FlushInterval: -1,
		ErrorLog:      log.New(io.Discard, "", 0), // it would name addresses
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.Out.URL, pr.Out.Host = u, ""
			for name := range pr.Out.Header {
				if strings.HasPrefix(name, "Sec-") && !strings.HasPrefix(name, "Sec-Websocket-") {
					pr.Out.Header.Del(name)
				}
			}
			for _, name := range []string{"Origin", "Referer", "Authorization", "Cookie"} {
				pr.Out.Header.Del(name)
				pr.Out.Trailer.Del(name)
			}
			if t.Bearer != "" {
				pr.Out.Header.Set("Authorization", "Bearer "+t.Bearer)
			}
		},
		ModifyResponse: func(resp *http.Response) error {
			resp.Header.Del("Set-Cookie")
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if context.Cause(r.Context()) == nil {
				slog.Warn("relay: service unreachable")
			}
			httpx.Refuse(w, http.StatusBadGateway, "service unreachable")
		},
	}
	rp.ServeHTTP(w, r)
}
