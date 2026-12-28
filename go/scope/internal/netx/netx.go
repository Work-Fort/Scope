// SPDX-License-Identifier: Apache-2.0

// Package netx builds the HTTP and WebSocket clients. They all trust the same
// roots and none follows a redirect: requests carry cookies and tokens, which
// must not travel to an address the peer chose.
package netx

import (
	"crypto/tls"
	"crypto/x509"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	_ "golang.org/x/crypto/x509roots/fallback" // for images without CA certificates
)

var (
	extraMu sync.Mutex
	extra   []*x509.Certificate
)

// RegisterExtraCAs adds DER roots, such as the ones a user installed on
// Android. Call it before building clients.
func RegisterExtraCAs(ders [][]byte) {
	var certs []*x509.Certificate
	for _, d := range ders {
		if c, err := x509.ParseCertificate(d); err == nil {
			certs = append(certs, c)
		}
	}
	extraMu.Lock()
	extra = certs
	extraMu.Unlock()
}

// TLSConfig trusts the system's roots, the registered ones and the PEM bundles
// named by WORKFORT_CA_BUNDLE and SSL_CERT_FILE.
func TLSConfig() *tls.Config {
	var roots *x509.CertPool
	if os.Getenv("WORKFORT_CA_BUNDLE") != "" || os.Getenv("SSL_CERT_FILE") != "" || hasExtra() {
		pool, err := x509.SystemCertPool()
		if err != nil {
			pool = x509.NewCertPool()
		}
		extraMu.Lock()
		for _, c := range extra {
			pool.AddCert(c)
		}
		extraMu.Unlock()
		for _, env := range []string{"WORKFORT_CA_BUNDLE", "SSL_CERT_FILE"} {
			path := strings.TrimSpace(os.Getenv(env))
			if path == "" {
				continue
			}
			pem, err := os.ReadFile(path)
			if err != nil {
				slog.Warn("CA bundle not read", "env", env, "error", err)
			} else if !pool.AppendCertsFromPEM(pem) {
				slog.Warn("CA bundle has no certificates", "env", env)
			}
		}
		roots = pool
	}
	return &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}
}

func hasExtra() bool {
	extraMu.Lock()
	defer extraMu.Unlock()
	return len(extra) > 0
}

func noRedirect(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

// Client is for small requests: timeout covers all of one.
func Client(timeout time.Duration) *http.Client {
	return &http.Client{Timeout: timeout, CheckRedirect: noRedirect, Transport: &http.Transport{
		Proxy: http.ProxyFromEnvironment, TLSClientConfig: TLSConfig(), ForceAttemptHTTP2: true,
		DialContext:         (&net.Dialer{Timeout: 10 * time.Second}).DialContext,
		TLSHandshakeTimeout: 10 * time.Second, IdleConnTimeout: 90 * time.Second,
	}}
}

// Dialer opens WebSockets.
func Dialer() *websocket.Dialer {
	return &websocket.Dialer{TLSClientConfig: TLSConfig(), HandshakeTimeout: 30 * time.Second}
}
