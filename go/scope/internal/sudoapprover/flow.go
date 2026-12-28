// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// This machine's requests in Flow: a small client for the few calls that filing and following
// them takes. It only connects out.

const (
	callTimeout    = time.Minute // For one call, uploads of the largest request included.
	connectTimeout = 15 * time.Second
	// streamTimeout: the event stream is opened again after this long, so that one that died
	// without a sign isn't waited for. The requests are read again each time.
	streamTimeout = 15 * time.Minute
	maxAnswer     = 32 * 1024 * 1024 // The most that is read of one answer.
)

// openSteps are the steps of the workflow that aren't the end of it, in the order in which an
// item moves through them.
var openSteps = []string{"draft", "waiting", "approved", "refused"}

const (
	// jobStep is where the item of each fixed job stays for as long as the machine has the
	// job. WorkFort finds the jobs of all machines by this key.
	jobStep    = "fixed_job"
	jobRemoved = "fixed_job_removed" // Its end.
)

// The fields of a job's item, all text. The machine writes them, except fieldOff. Nobody
// vouches for them: only the signature in fieldOff counts.
const (
	fieldJobName = "job_name"
	fieldState   = "fixed_job_state" // workfort.scope.v1.FixedJobState, as JSON.
	fieldRuns    = "fixed_job_runs"  // A JSON array of workfort.scope.v1.FixedJobRun, newest first.
	// fieldOff is from WorkFort: workfort.flow.v1.ApprovalSignature, as JSON, over a
	// RemoteJobDisableStatement.
	fieldOff        = "fixed_job_off"
	fieldOffSeen    = "fixed_job_off_seen"    // SHA-256 of the fieldOff that the machine has dealt with.
	fieldOffRefused = "fixed_job_off_refused" // Why that one didn't count. Empty if it did.
)

// flowRefusal is Flow's refusal of one call. Any other error means that Flow can't be reached
// or doesn't work: nothing else will either.
type flowRefusal struct {
	status int // 0: found here, not an answer of Flow.
	text   string
}

func (e *flowRefusal) Error() string {
	if e.status == 0 {
		return e.text
	}
	return fmt.Sprintf("Flow refused a call (%d): %s", e.status, e.text)
}

func refusedHere(format string, args ...any) error {
	return &flowRefusal{0, fmt.Sprintf(format, args...)}
}

func isRefusal(err error) bool {
	var e *flowRefusal
	return errors.As(err, &e)
}

func unavailable(err error) error { return fmt.Errorf("Flow can't be reached: %w", err) }

// flowItem is an item of this machine's instance. Its fields are hints to find it again;
// nothing is approved or run because of them.
type flowItem struct {
	id string
	// step is its name in the workflow, or its ID for an unknown one.
	step                                string
	machineID, requestID, requestSHA256 string
	lastRefusal                         string // Why the last answer didn't count, as noted in Flow.
	jobName                             string // Set for the item of a fixed job, which is no request.
}

// jobItem is the item of a fixed job.
type jobItem struct {
	id                       string
	step                     string // draft until it is complete, then jobStep.
	machineID, jobName       string
	state, runs              string
	off, offSeen, offRefused string
}

// newItem is what a new item says. Approvers decide on the attached request only.
type newItem struct {
	title, description string
	fields             map[string]string
}

type attachment struct {
	name string
	size int64
}

// flowCalls are the calls to Flow. An interface so that tests can put a made-up Flow here.
type flowCalls interface {
	// openItems is every item that hasn't ended.
	openItems() ([]flowItem, error)
	// item is nil without an error if it is gone.
	item(id string) (*flowItem, error)
	create(newItem) (id string, err error)
	attachments(item string) ([]attachment, error)
	attach(item, name string, data []byte) error
	// setFields sets some fields at once and leaves the others.
	setFields(item string, fields map[string]string) error
	// jobItems are the items of this machine's fixed jobs, half-made ones included.
	jobItems() ([]jobItem, error)
	// transition moves the item along the transition with this key.
	transition(item, key, reason string) error
	// lastAnswer is the newest answer at the gate. Empty without one.
	lastAnswer(item string) (flowAnswer, error)
}

type flowClient struct {
	config        *RemoteConfig
	token         string
	transport     *http.Transport
	calls, stream *http.Client
}

// readTrusted reads a file that only root may change and, if it is a secret, read.
func readTrusted(path string, secret bool, trusted uint32) ([]byte, error) {
	real, err := canonical(path)
	if err != nil {
		return nil, at(path, err)
	}
	check := onlyChangeableBy
	if secret {
		check = onlyReadableBy
	}
	if err := check(real, trusted); err != nil {
		return nil, err
	}
	b, err := os.ReadFile(real)
	if err != nil {
		return nil, at(path, err)
	}
	return b, nil
}

func certificates(data []byte, path string) (found []*x509.Certificate, err error) {
	for {
		var block *pem.Block
		if block, data = pem.Decode(data); block == nil {
			break
		}
		if block.Type != "CERTIFICATE" {
			continue
		}
		c, err := x509.ParseCertificate(block.Bytes)
		if err != nil {
			return nil, at(path, err)
		}
		found = append(found, c)
	}
	if len(found) == 0 {
		return nil, fmt.Errorf("%s holds no certificate", path)
	}
	return found, nil
}

// newFlowClient reads the token and the certificates again, because they get renewed.
func newFlowClient(c *RemoteConfig, trusted uint32) (*flowClient, error) {
	f := &flowClient{config: c}
	if c.TokenFile != "" {
		b, err := readTrusted(c.TokenFile, true, trusted)
		if err != nil {
			return nil, err
		}
		f.token = strings.TrimSpace(string(b))
		if f.token == "" || strings.ContainsFunc(f.token, func(r rune) bool { return r <= ' ' || r > '~' }) {
			return nil, fmt.Errorf("%s holds no token", c.TokenFile)
		}
	}
	settings := &tls.Config{MinVersion: tls.VersionTLS12}
	if c.CAFile != "" {
		b, err := readTrusted(c.CAFile, false, trusted)
		if err != nil {
			return nil, err
		}
		roots, err := certificates(b, c.CAFile)
		if err != nil {
			return nil, err
		}
		settings.RootCAs = x509.NewCertPool()
		for _, root := range roots {
			settings.RootCAs.AddCert(root)
		}
	}
	if c.ClientCertFile != "" && c.ClientKeyFile != "" {
		chain, err := readTrusted(c.ClientCertFile, false, trusted)
		if err != nil {
			return nil, err
		}
		if _, err := certificates(chain, c.ClientCertFile); err != nil {
			return nil, err
		}
		key, err := readTrusted(c.ClientKeyFile, true, trusted)
		if err != nil {
			return nil, err
		}
		pair, err := tls.X509KeyPair(chain, key)
		if err != nil {
			return nil, at(c.ClientKeyFile, err)
		}
		settings.Certificates = []tls.Certificate{pair}
	}
	f.transport = &http.Transport{
		Proxy:               http.ProxyFromEnvironment,
		DialContext:         (&net.Dialer{Timeout: connectTimeout}).DialContext,
		TLSHandshakeTimeout: connectTimeout,
		TLSClientConfig:     settings,
	}
	client := func(timeout time.Duration) *http.Client {
		return &http.Client{Transport: f.transport, Timeout: timeout,
			// The credentials go to Flow only.
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	}
	f.calls, f.stream = client(callTimeout), client(streamTimeout)
	return f, nil
}

func (f *flowClient) close() { f.transport.CloseIdleConnections() }

func (f *flowClient) request(method, path, kind string, body []byte) (*http.Request, error) {
	r, err := http.NewRequestWithContext(context.Background(), method, strings.TrimRight(f.config.FlowURL, "/")+path, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	r.Header.Set("User-Agent", "workfort-sudo-approver")
	if kind != "" {
		r.Header.Set("Content-Type", kind)
	}
	if f.token != "" {
		r.Header.Set("Authorization", "Bearer "+f.token)
	}
	return r, nil
}

// call makes one call and returns the body of its answer.
func (f *flowClient) call(method, path, kind string, body []byte) ([]byte, error) {
	r, err := f.request(method, path, kind, body)
	if err != nil {
		return nil, unavailable(err)
	}
	answer, err := f.calls.Do(r)
	if err != nil {
		return nil, unavailable(err)
	}
	defer answer.Body.Close()
	b, err := io.ReadAll(io.LimitReader(answer.Body, maxAnswer+1))
	if err != nil {
		return nil, unavailable(err)
	}
	status := answer.StatusCode
	switch {
	case len(b) > maxAnswer:
		return nil, unavailable(errors.New("the answer is too large"))
	case status >= 200 && status < 300:
		return b, nil
	// Signed out, too many calls, or not Flow at all: true for any call.
	case status < 400 || status == 401 || status == 429 || status >= 500:
		return nil, unavailable(errors.New(problem(status, b)))
	}
	return nil, &flowRefusal{status, problem(status, b)}
}

func (f *flowClient) send(method, path string, m wire.Message) ([]byte, error) {
	b, err := wire.Encode(m)
	if err != nil {
		return nil, unavailable(err)
	}
	return f.call(method, path, "application/json", b)
}

func unreadable(err error) error { return unavailable(fmt.Errorf("unreadable answer: %w", err)) }

func itemPath(id, more string) string { return "/v1/items/" + url.PathEscape(id) + more }

func (f *flowClient) instancePath(more string) string {
	return "/v1/instances/" + url.PathEscape(f.config.FlowInstance) + more
}

func (f *flowClient) readItem(i *wire.FlowItem) flowItem {
	step := i.CurrentStepId
	for _, s := range openSteps {
		if f.config.StepID(s) == step {
			step = s
			break
		}
	}
	text := func(name string) string { return wire.TextField(i.Fields, name) }
	return flowItem{id: i.Id, step: step, machineID: text("machine_id"), requestID: text("request_id"),
		requestSHA256: text("request_sha256"), lastRefusal: text(fieldRefusal), jobName: text(fieldJobName)}
}

// itemsAt are the items at one step of the workflow.
func (f *flowClient) itemsAt(step string) ([]*wire.FlowItem, error) {
	b, err := f.call(http.MethodGet, f.instancePath("/items?horizon=all&step_id="+url.QueryEscape(f.config.StepID(step))), "", nil)
	if err != nil {
		return nil, err
	}
	items, err := wire.DecodeList[wire.FlowItem](b, "items")
	if err != nil {
		return nil, unreadable(err)
	}
	return items, nil
}

// follow follows the instance's events until the connection ends, and calls changed once it
// is open and for each event. What they say doesn't matter: the items are read again.
func (f *flowClient) follow(changed func()) error {
	r, err := f.request(http.MethodGet, f.instancePath("/events"), "", nil)
	if err != nil {
		return err
	}
	r.Header.Set("Accept", "text/event-stream")
	answer, err := f.stream.Do(r)
	if err != nil {
		return err
	}
	defer answer.Body.Close()
	if answer.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(io.LimitReader(answer.Body, 64*1024))
		return errors.New(problem(answer.StatusCode, b))
	}
	lines, starts := bufio.NewReaderSize(answer.Body, 64*1024), true
	for {
		line, err := lines.ReadSlice('\n')
		if starts && (bytes.HasPrefix(line, []byte("data:")) || bytes.HasPrefix(line, []byte(": connected"))) {
			changed()
		}
		// The rest of a long line is no line.
		starts = err == nil
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil && !errors.Is(err, bufio.ErrBufferFull) {
			return err
		}
	}
}

// problem is Flow's explanation of an error, short and on one line.
func problem(status int, body []byte) string {
	var all map[string]any
	_ = json.Unmarshal(body, &all)
	detail := ""
	for _, name := range []string{"detail", "error", "title"} {
		if text, ok := all[name].(string); ok {
			detail = text
			break
		}
	}
	clean := []rune(strings.Map(func(c rune) rune {
		if unicode.IsControl(c) {
			return ' '
		}
		return c
	}, detail))
	return strings.TrimRight(fmt.Sprintf("HTTP %d %s", status, string(clean[:min(300, len(clean))])), " ")
}

func (f *flowClient) openItems() (found []flowItem, err error) {
	// In this order, an item that an approver moves meanwhile is seen twice rather than not at
	// all; the later step is the newer one.
	for _, step := range openSteps {
		items, err := f.itemsAt(step)
		if err != nil {
			return nil, err
		}
		for _, i := range items {
			found = slices.DeleteFunc(found, func(before flowItem) bool { return before.id == i.Id })
			found = append(found, f.readItem(i))
		}
	}
	return found, nil
}

func (f *flowClient) item(id string) (*flowItem, error) {
	b, err := f.call(http.MethodGet, itemPath(id, ""), "", nil)
	var no *flowRefusal
	if errors.As(err, &no) && no.status == http.StatusNotFound {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	i := &wire.FlowItem{}
	if err := wire.Decode(b, i); err != nil {
		return nil, unreadable(err)
	}
	found := f.readItem(i)
	return &found, nil
}

func (f *flowClient) create(n newItem) (string, error) {
	b, err := f.send(http.MethodPost, f.instancePath("/items"),
		&wire.FlowCreateItem{Title: n.title, Description: n.description, Fields: wire.TextFields(n.fields)})
	if err != nil {
		return "", err
	}
	i := &wire.FlowItem{}
	if wire.Decode(b, i) != nil || i.Id == "" {
		return "", unavailable(errors.New("unreadable answer to a new item"))
	}
	return i.Id, nil
}

func (f *flowClient) attachments(item string) ([]attachment, error) {
	b, err := f.call(http.MethodGet, itemPath(item, "/attachments"), "", nil)
	if err != nil {
		return nil, err
	}
	all, err := wire.DecodeList[wire.FlowAttachment](b, "attachments")
	if err != nil {
		return nil, unreadable(err)
	}
	var found []attachment
	for _, a := range all {
		found = append(found, attachment{a.Filename, a.SizeBytes})
	}
	return found, nil
}

func (f *flowClient) attach(item, name string, data []byte) error {
	// Not as JSON: Flow would read that as an order to copy a file.
	_, err := f.call(http.MethodPost, itemPath(item, "/attachments?filename="+url.QueryEscape(name)), "application/octet-stream", data)
	return err
}

func (f *flowClient) setFields(item string, fields map[string]string) error {
	_, err := f.send(http.MethodPatch, itemPath(item, ""), &wire.FlowUpdateItem{FieldsPatch: wire.TextFields(fields)})
	return err
}

func (f *flowClient) jobItems() (found []jobItem, err error) {
	for _, step := range []string{"draft", jobStep} {
		items, err := f.itemsAt(step)
		if err != nil {
			return nil, err
		}
		for _, i := range items {
			text := func(name string) string { return wire.TextField(i.Fields, name) }
			if text(fieldJobName) == "" {
				continue
			}
			found = slices.DeleteFunc(found, func(before jobItem) bool { return before.id == i.Id })
			found = append(found, jobItem{id: i.Id, step: step, machineID: text("machine_id"), jobName: text(fieldJobName),
				state: text(fieldState), runs: text(fieldRuns), off: text(fieldOff), offSeen: text(fieldOffSeen),
				offRefused: text(fieldOffRefused)})
		}
	}
	return found, nil
}

func (f *flowClient) transition(item, key, reason string) error {
	_, err := f.send(http.MethodPost, itemPath(item, "/transition"), &wire.FlowTransitionItem{TransitionId: key, Reason: reason})
	return err
}

func (f *flowClient) lastAnswer(item string) (flowAnswer, error) {
	b, err := f.call(http.MethodGet, itemPath(item, "/approvals"), "", nil)
	if err != nil {
		return flowAnswer{}, err
	}
	all, err := wire.DecodeList[wire.FlowApproval](b, "approvals")
	if err != nil {
		return flowAnswer{}, unreadable(err)
	}
	if len(all) == 0 {
		return flowAnswer{}, nil
	}
	last := all[len(all)-1] // Oldest first.
	return flowAnswer{last.Id, last.Decision, last.Signature}, nil
}
