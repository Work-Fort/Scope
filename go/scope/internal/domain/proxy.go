// SPDX-License-Identifier: Apache-2.0

package domain

// ProxyTarget is where a request goes and which credentials go with it.
type ProxyTarget struct {
	Base string
	// Path is escaped, as it came; Query is passed on verbatim.
	Path, Query string
	// Bearer is the only Authorization the backend gets.
	Bearer string
	// SessionCookie passes the caller's session cookie on. Whoever has it can get
	// a token for the user: only for the sign-in service. Only its answers may set
	// cookies.
	SessionCookie bool
	// SignedMedia: the backend learns what the answer is for (Sec-Fetch-Dest), as
	// it answers a frame and a page of its own with different policies.
	SignedMedia bool
}

// ProxyError is a request that got no answer from the backend. Its text is for
// the caller: no addresses, and no query, which can hold a signature.
type ProxyError struct {
	// Status is the HTTP status the caller gets.
	Status int
	Text   string
	Cause  error
}

func (e *ProxyError) Error() string { return e.Text }
func (e *ProxyError) Unwrap() error { return e.Cause }
