// SPDX-License-Identifier: Apache-2.0

//go:build linux

package deviced

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/sentinelv1"
)

const maxAnswer = 8 << 20

// refusal is an answer of Devices that says no.
type refusal struct {
	status int
	code   string
}

func (r *refusal) Error() string { return fmt.Sprintf("Devices refused it: %d %s", r.status, r.code) }

func refused(err error, code string) bool {
	var r *refusal
	return errors.As(err, &r) && r.code == code
}

// client talks to the Devices service of one Fort.
type client struct {
	http *http.Client
	now  func() time.Time
	// offset is what the clock here is behind the Fort's. Only after the Fort said so.
	offset time.Duration
}

func newClient(transport http.RoundTripper, now func() time.Time) *client {
	return &client{now: now, http: &http.Client{Timeout: time.Minute, Transport: transport,
		// A redirect would take the code or the credential elsewhere.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
}

// endpoint is the https address of host: what a person types, or an address without a path.
func endpoint(host string) (string, error) {
	host = strings.TrimSpace(host)
	if !strings.Contains(host, "://") {
		host = "https://" + host
	}
	u, err := url.Parse(host)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || strings.Trim(u.Path, "/") != "" {
		return "", errors.New("not the address of a Fort")
	}
	if port := u.Port(); port != "" {
		if _, err := net.LookupPort("tcp", port); err != nil {
			return "", errors.New("not the address of a Fort")
		}
	}
	return "https://" + u.Host, nil
}

// send posts a body and reads the answer into out.
func (c *client) send(ctx context.Context, address string, body []byte, header http.Header, out sentinelv1.Message) (date time.Time, err error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, address, bytes.NewReader(body))
	if err != nil {
		return date, err
	}
	if header != nil {
		req.Header = header
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	resp, err := c.http.Do(req)
	if err != nil {
		return date, err
	}
	defer resp.Body.Close()
	answer, err := io.ReadAll(io.LimitReader(resp.Body, maxAnswer+1))
	if err != nil {
		return date, err
	}
	if len(answer) > maxAnswer {
		return date, errors.New("the answer is too long")
	}
	date, _ = http.ParseTime(resp.Header.Get("Date"))
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		var p sentinelv1.Problem
		_ = sentinelv1.Decode(answer, &p) // a gateway's own page has no code
		return date, &refusal{resp.StatusCode, p.Code}
	}
	return date, sentinelv1.Decode(answer, out)
}

// claim and confirm are the two steps of enrolling: see enrollment.proto.

func (c *client) claim(ctx context.Context, base string, k deviceKey, code, hostname string, form sentinelv1.ReportedFormFactor) (*sentinelv1.ClaimEnrollmentResponse, error) {
	lines, err := claimLines(code, thumbprint(k), k.Protection())
	signature, err := sign(k, lines, err)
	if err != nil {
		return nil, err
	}
	body, err := sentinelv1.Encode(&sentinelv1.ClaimEnrollmentRequest{EnrollmentCode: code, DeviceKey: k.Public(), KeyProtection: k.Protection(),
		ReportedFormFactor: form, Hostname: hostname, ProofSignature: signature})
	if err != nil {
		return nil, err
	}
	var out sentinelv1.ClaimEnrollmentResponse
	_, err = c.send(ctx, base+"/v1/device/enrollment/claim", body, nil, &out)
	return &out, err
}

func (c *client) confirm(ctx context.Context, e *enrollment, k deviceKey) (*sentinelv1.ConfirmEnrollmentResponse, error) {
	lines, err := confirmLines(e.Claim, e.Challenge, e.binding())
	signature, err := sign(k, lines, err)
	if err != nil {
		return nil, err
	}
	body, err := sentinelv1.Encode(&sentinelv1.ConfirmEnrollmentRequest{ClaimId: e.Claim, Binding: e.binding(), ChallengeSignature: signature})
	if err != nil {
		return nil, err
	}
	var out sentinelv1.ConfirmEnrollmentResponse
	_, err = c.send(ctx, e.Endpoint+"/v1/device/enrollment/confirm", body, nil, &out)
	return &out, err
}

// The requests of an enrolled device. What is signed is the message, and not the route.
const (
	renewPath    = "/v1/device/credential/renew"
	checkInPath  = "/v1/device/check-in"
	claimPath    = "/v1/device/actions/claim"
	resultPath   = "/v1/device/actions/result"
	decisionPath = "/v1/device/restart-decision"
	ackPath      = "/v1/device/release/ack"
)

// call makes a request as the enrolled device. Without a credential it is only good for
// renewing and for acknowledging a release.
func (c *client) call(ctx context.Context, e *enrollment, k deviceKey, path, credential string, in, out sentinelv1.Message) error {
	body, err := sentinelv1.Encode(in)
	if err != nil {
		return err
	}
	for again := false; ; again = true {
		sent := c.now()
		header, err := c.proof(e, k, sentinelv1.Name(in), credential, body)
		if err != nil {
			return err
		}
		date, err := c.send(ctx, e.Endpoint+path, body, header, out)
		if again || date.IsZero() || !refused(err, "device_clock_skew") {
			return err
		}
		c.offset = date.Sub(sent)
	}
}

func (c *client) proof(e *enrollment, k deviceKey, name, credential string, body []byte) (http.Header, error) {
	nonce := make([]byte, 24)
	rand.Read(nonce) // never fails
	p := &sentinelv1.DeviceRequestProof{FortId: e.FortID, DeviceId: e.DeviceID, EnrollmentGeneration: e.Generation,
		Nonce: base64.RawURLEncoding.EncodeToString(nonce), IssuedAtUnix: c.now().Add(c.offset).Unix()}
	lines, err := requestLines(name, body, credential, p)
	if p.Signature, err = sign(k, lines, err); err != nil {
		return nil, err
	}
	proof, err := sentinelv1.Encode(p)
	if err != nil {
		return nil, err
	}
	h := http.Header{"Sentinel-Device-Proof": {base64.RawURLEncoding.EncodeToString(proof)}}
	if credential != "" {
		h.Set("Authorization", "Bearer "+credential)
	}
	return h, nil
}
