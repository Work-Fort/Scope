// SPDX-License-Identifier: Apache-2.0

//go:build linux

package deviced

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/sentinelv1"
)

// sentinel is a Devices service for tests. It checks signatures by itself, and not with the
// code under test.
type sentinel struct {
	t      *testing.T
	server *httptest.Server

	mu         sync.Mutex
	codes      map[string]bool // true: not used yet
	claim      string
	challenge  []byte
	key        ed25519.PublicKey
	thumbprint string
	generation int64
	enrolled   bool
	released   bool
	acked      bool
	credential string
	nonces     map[string]bool
	skew       time.Duration

	// dropConfirm loses that many answers of confirm, after they took effect.
	dropConfirm int
	down        bool

	pending   []*sentinelv1.PendingAction
	notices   []*sentinelv1.RestartNotice
	reconcile []string
	acks      []string
	onResult  func(*sentinelv1.ReportResultRequest) *sentinelv1.RestartNotice

	claims    []*sentinelv1.ClaimActionRequest
	results   []*sentinelv1.ReportResultRequest
	checkIns  []*sentinelv1.CheckInRequest
	decisions []*sentinelv1.RestartDecision
	output    map[string][]byte
	requests  []string
}

const testCode = "7K3M9QWX2RTB"

func newSentinel(t *testing.T) *sentinel {
	s := &sentinel{t: t, codes: map[string]bool{testCode: true}, generation: 2, nonces: map[string]bool{}, output: map[string][]byte{}}
	s.server = httptest.NewUnstartedServer(http.HandlerFunc(s.serve))
	s.server.Config.ErrorLog = log.New(io.Discard, "", 0)
	s.server.StartTLS()
	t.Cleanup(s.server.Close)
	return s
}

func (s *sentinel) do(f func()) {
	s.mu.Lock()
	defer s.mu.Unlock()
	f()
}

func (s *sentinel) client() *client {
	roots := x509.NewCertPool()
	roots.AddCert(s.server.Certificate())
	return newClient(transport(&tls.Config{RootCAs: roots}), wallClock)
}

func (s *sentinel) host() string { return strings.TrimPrefix(s.server.URL, "https://") }

func (s *sentinel) binding() *sentinelv1.EnrollmentBinding {
	return &sentinelv1.EnrollmentBinding{FortId: "fort_home", DeviceId: "dev_1", EnrollmentGeneration: s.generation, DeviceKeyThumbprint: s.thumbprint, Scope: sentinelv1.ScopeFullMachine}
}

func sha(b []byte) string { h := sha256.Sum256(b); return hex.EncodeToString(h[:]) }

func (s *sentinel) signed(signature []byte, lines ...string) bool {
	return s.key != nil && ed25519.Verify(s.key, []byte(strings.Join(lines, "\n")), signature)
}

func (s *sentinel) newCredential() *sentinelv1.DeviceCredential {
	s.credential = rand.Text()
	now := time.Now().Add(s.skew)
	return &sentinelv1.DeviceCredential{Credential: s.credential, Binding: s.binding(), ExpiresAt: sentinelv1.At(now.Add(time.Hour)), RenewBefore: sentinelv1.At(now.Add(40 * time.Minute))}
}

func (s *sentinel) serve(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	body, _ := io.ReadAll(r.Body)
	s.requests = append(s.requests, r.URL.Path)
	w.Header().Set("Date", time.Now().Add(s.skew).UTC().Format(http.TimeFormat))
	if s.down {
		panic(http.ErrAbortHandler)
	}
	answer := func(m sentinelv1.Message) {
		b, err := sentinelv1.Encode(m)
		if err != nil {
			s.t.Error(err)
		}
		w.Write(b)
	}
	refuse := func(status int, code string) {
		w.WriteHeader(status)
		fmt.Fprintf(w, `{"code":%q}`, code)
	}
	read := func(m sentinelv1.Message) bool {
		if err := sentinelv1.DecodeStrict(body, m); err != nil {
			s.t.Errorf("%s: %v", r.URL.Path, err)
			refuse(400, "invalid_request")
			return false
		}
		return true
	}
	// proven checks the proof of an enrolled device.
	proven := func(name string, withCredential bool) bool {
		raw, err := base64.RawURLEncoding.DecodeString(r.Header.Get("Sentinel-Device-Proof"))
		var p sentinelv1.DeviceRequestProof
		if err != nil || sentinelv1.DecodeStrict(raw, &p) != nil {
			refuse(401, "device_proof_invalid")
			return false
		}
		credential, hash := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "), ""
		if credential != "" {
			hash = sha([]byte(credential))
		}
		if !s.enrolled || p.FortId != "fort_home" || p.DeviceId != "dev_1" || p.EnrollmentGeneration != s.generation || s.nonces[p.Nonce] || len(p.Nonce) < 22 ||
			!s.signed(p.Signature, "workfort.sentinel.v1.request", name, p.FortId, p.DeviceId, fmt.Sprint(p.EnrollmentGeneration), sha(body), hash, p.Nonce, fmt.Sprint(p.IssuedAtUnix)) {
			refuse(401, "device_proof_invalid")
			return false
		}
		if d := time.Until(time.Unix(p.IssuedAtUnix, 0)); (d - s.skew).Abs() > time.Minute {
			refuse(401, "device_clock_skew")
			return false
		}
		s.nonces[p.Nonce] = true
		if withCredential && (credential == "" || credential != s.credential) {
			refuse(401, "device_credential_expired")
			return false
		}
		return true
	}
	release := func() *sentinelv1.ReleaseDirective {
		return &sentinelv1.ReleaseDirective{EnrollmentGeneration: s.generation, ReleasedAt: sentinelv1.At(time.Now())}
	}
	switch r.URL.Path {
	case "/v1/device/enrollment/claim":
		var in sentinelv1.ClaimEnrollmentRequest
		if !read(&in) {
			return
		}
		if !s.codes[in.EnrollmentCode] {
			refuse(403, "enrollment_code_invalid")
			return
		}
		key, err := x509.ParsePKIXPublicKey(in.DeviceKey.SpkiDer)
		if err != nil {
			s.t.Error(err)
		}
		s.key, s.thumbprint = key.(ed25519.PublicKey), sha(in.DeviceKey.SpkiDer)
		if !s.signed(in.ProofSignature, "workfort.sentinel.v1.claim", sha([]byte(in.EnrollmentCode)), s.thumbprint, "KEY_PROTECTION_SOFTWARE_ROOT_ONLY") {
			refuse(401, "device_proof_invalid")
			return
		}
		s.codes[in.EnrollmentCode] = false
		s.claim, s.challenge = "clm_"+rand.Text(), []byte(rand.Text()+rand.Text())
		answer(&sentinelv1.ClaimEnrollmentResponse{ClaimId: s.claim, Binding: s.binding(), FortDisplayName: "Home Fort", Challenge: s.challenge, ExpiresAt: sentinelv1.At(time.Now().Add(15 * time.Minute)), SentinelEndpoint: s.server.URL})
	case "/v1/device/enrollment/confirm":
		var in sentinelv1.ConfirmEnrollmentRequest
		if !read(&in) {
			return
		}
		if s.claim == "" || in.ClaimId != s.claim {
			refuse(409, "claim_expired")
			return
		}
		b := s.binding()
		if !sentinelv1.Equal(in.Binding, b) || !s.signed(in.ChallengeSignature, "workfort.sentinel.v1.confirm", s.claim, sha(s.challenge), b.FortId, b.DeviceId, fmt.Sprint(b.EnrollmentGeneration), b.DeviceKeyThumbprint, "ENROLLMENT_SCOPE_FULL_MACHINE") {
			refuse(401, "device_proof_invalid")
			return
		}
		s.enrolled = true
		if s.dropConfirm > 0 {
			s.dropConfirm--
			panic(http.ErrAbortHandler)
		}
		answer(&sentinelv1.ConfirmEnrollmentResponse{Credential: s.newCredential(), FortDisplayName: "Home Fort"})
	case renewPath:
		if !read(new(sentinelv1.RenewDeviceCredentialRequest)) || !proven("workfort.sentinel.v1.RenewDeviceCredentialRequest", false) {
			return
		}
		field, m := "credential", sentinelv1.Message(s.newCredential())
		if s.released {
			field, m = "release", release()
		}
		b, _ := sentinelv1.Encode(m)
		fmt.Fprintf(w, `{%q:%s}`, field, b)
	case checkInPath:
		var in sentinelv1.CheckInRequest
		if !read(&in) || !proven("workfort.sentinel.v1.CheckInRequest", !s.released) {
			return
		}
		s.checkIns = append(s.checkIns, &in)
		if s.released {
			answer(&sentinelv1.CheckInResponse{Release: release()})
			return
		}
		answer(&sentinelv1.CheckInResponse{PendingActions: s.pending, RestartNotices: s.notices, NextCheckInSeconds: 1, ReconcileOperationIds: s.reconcile, AcknowledgedOperationIds: s.acks})
	case claimPath:
		var in sentinelv1.ClaimActionRequest
		if !read(&in) || !proven("workfort.sentinel.v1.ClaimActionRequest", true) {
			return
		}
		already := slices.ContainsFunc(s.claims, func(c *sentinelv1.ClaimActionRequest) bool { return c.OperationId == in.OperationId })
		s.claims = append(s.claims, &in)
		at := slices.IndexFunc(s.pending, func(p *sentinelv1.PendingAction) bool { return p.OperationId == in.OperationId })
		if at < 0 || s.pending[at].NormalizedActionSha256 != in.NormalizedActionSha256 || in.EnrollmentGeneration != s.generation {
			refuse(409, "operation_conflict")
			return
		}
		p := s.pending[at]
		answer(&sentinelv1.ClaimActionResponse{AlreadyClaimed: already, Operation: &sentinelv1.DeviceOperation{OperationId: p.OperationId, DeviceId: "dev_1",
			EnrollmentGeneration: s.generation, NormalizedAction: p.NormalizedAction, NormalizedActionSha256: p.NormalizedActionSha256, State: sentinelv1.OperationClaimed}})
	case resultPath:
		var in sentinelv1.ReportResultRequest
		if !read(&in) || !proven("workfort.sentinel.v1.ReportResultRequest", true) {
			return
		}
		s.results = append(s.results, &in)
		next := int64(1)
		for _, c := range in.Output {
			s.output[in.OperationId] = append(s.output[in.OperationId], c.Data...)
			next = c.Sequence + 1
		}
		out := &sentinelv1.ReportResultResponse{NextOutputSequence: next}
		if s.onResult != nil {
			if n := s.onResult(&in); n != nil {
				s.notices = []*sentinelv1.RestartNotice{n}
				out.RestartNotice = n
			}
		}
		answer(out)
	case decisionPath:
		var in sentinelv1.RestartDecisionRequest
		if !read(&in) || !proven("workfort.sentinel.v1.RestartDecisionRequest", true) {
			return
		}
		s.decisions = append(s.decisions, in.Decision)
		at := slices.IndexFunc(s.notices, func(n *sentinelv1.RestartNotice) bool { return n.NoticeId == in.Decision.NoticeId })
		if at < 0 {
			refuse(409, "notice_not_current")
			return
		}
		n := sentinelv1.Clone(s.notices[at])
		if in.Decision.DeferUntil != nil {
			n.ScheduledAt = in.Decision.DeferUntil
		}
		s.notices[at] = n
		answer(&sentinelv1.RestartDecisionResponse{RestartNotice: n})
	case ackPath:
		if !read(new(sentinelv1.ReleaseAckRequest)) || !proven("workfort.sentinel.v1.ReleaseAckRequest", false) {
			return
		}
		s.acked = true
		answer(&sentinelv1.ReleaseAckResponse{State: sentinelv1.DeviceReleased})
	default:
		s.t.Errorf("the device asks for %s", r.URL.Path)
		refuse(404, "not_found")
	}
}

func normalized(t *testing.T, text string) *sentinelv1.NormalizedAction {
	t.Helper()
	a := new(sentinelv1.NormalizedAction)
	if err := sentinelv1.DecodeStrict([]byte(text), a); err != nil {
		t.Fatal(err)
	}
	return a
}

// order puts an action in front of the computer.
func (s *sentinel) order(id string, a *sentinelv1.NormalizedAction) {
	sum, err := sentinelv1.Digest(a)
	if err != nil {
		s.t.Fatal(err)
	}
	s.do(func() {
		s.pending = append(s.pending, &sentinelv1.PendingAction{OperationId: id, RolloutId: "rol_1", NormalizedAction: a, NormalizedActionSha256: sum})
	})
}

// states are the reported ones of an operation, without repetitions.
func (s *sentinel) states(id string) (out []sentinelv1.DeviceOperationState) {
	s.do(func() {
		for _, r := range s.results {
			if r.OperationId == id {
				out = append(out, r.State)
			}
		}
	})
	return slices.Compact(out)
}

func (s *sentinel) last(id string) (out *sentinelv1.ReportResultRequest) {
	s.do(func() {
		for _, r := range s.results {
			if r.OperationId == id {
				out = r
			}
		}
	})
	return out
}

// computer is a machine for tests, whose files are in a folder.
type computer struct {
	t        *testing.T
	m        *machine
	dir      store
	mu       sync.Mutex
	sessions []session
	unsure   bool
}

func (c *computer) file(path, content string) {
	c.t.Helper()
	p := c.m.path(path)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		c.t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		c.t.Fatal(err)
	}
}

func (c *computer) signIn(s ...session) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.sessions = s
}

func me(kind string) session {
	return session{uid: uint32(os.Getuid()), user: "alex", class: "user", kind: kind, state: "active"}
}

func newComputer(t *testing.T) *computer {
	c := &computer{t: t, dir: store{t.TempDir()}}
	c.m = &machine{root: t.TempDir(), run: func(context.Context, ...string) ([]byte, int, error) { return nil, 0, nil },
		uname: func() (string, string) { return "6.18.4", "x86_64" },
		disk:  func() *sentinelv1.DiskUsage { return &sentinelv1.DiskUsage{UsedBytes: 1, TotalBytes: 3, FreeBytes: 2} },
		sessions: func(context.Context) ([]session, error) {
			c.mu.Lock()
			defer c.mu.Unlock()
			if c.unsure {
				return nil, fmt.Errorf("no logind")
			}
			return slices.Clone(c.sessions), nil
		}}
	c.boot("boot-1")
	c.file("/etc/os-release", "ID=fedora\nPRETTY_NAME=\"Fedora Linux 45\"\nVERSION_ID=45\n")
	c.file("/proc/stat", "cpu 1\nbtime 1798850000\n")
	c.file("/sys/class/dmi/id/chassis_type", "10\n")
	return c
}

func (c *computer) boot(id string) { c.file("/proc/sys/kernel/random/boot_id", id+"\n") }

// enroller enrolls this computer without systemd.
func (c *computer) enroller(s *sentinel) (*Enroller, *[]string) {
	var actions []string
	return &Enroller{store: c.dir, client: s.client(), machine: c.m, service: func(_ context.Context, a string) error { actions = append(actions, a); return nil }}, &actions
}

// fakePackages is a package manager whose update is a shell command.
type fakePackages struct {
	mu      sync.Mutex
	script  string
	updated func() (bool, error)
	old     bool
	updates int
	arch    bool
}

func (p *fakePackages) kind() sentinelv1.PackageManager { return sentinelv1.ManagerDnf }
func (p *fakePackages) partial() bool                   { return !p.arch }
func (p *fakePackages) update(a *sentinelv1.NormalizedAction) ([]string, error) {
	if p.arch && a.GetFullUpgrade() == nil {
		return nil, errUnsupported
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.updates++
	return []string{"sh", "-c", p.script}, nil
}
func (p *fakePackages) done(context.Context, *sentinelv1.NormalizedAction) (bool, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.updated()
}
func (p *fakePackages) stale(context.Context) bool { p.mu.Lock(); defer p.mu.Unlock(); return p.old }
func (p *fakePackages) check(context.Context) (int, *int, error) {
	n := 1
	return 3, &n, nil
}
func (p *fakePackages) pending() []string            { return []string{"sh", "-c", "echo pending"} }
func (p *fakePackages) versions(n []string) []string { return append([]string{"echo"}, n...) }

// service is a running daemon.
type service struct {
	*daemon
	t       *testing.T
	socket  string
	reboots chan struct{}
	walls   chan string
	end     func()
	done    chan error
}

// serve starts the service. set changes the daemon before.
func (c *computer) serve(s *sentinel, set func(*daemon)) *service {
	c.t.Helper()
	d := newDaemon(c.dir, s.client(), c.m)
	v := &service{daemon: d, t: c.t, reboots: make(chan struct{}, 10), walls: make(chan string, 10), done: make(chan error, 1)}
	d.poll = 10 * time.Millisecond
	d.reboot = func(context.Context) error { v.reboots <- struct{}{}; return nil }
	d.wall = func(_ context.Context, text string) error { v.walls <- text; return nil }
	d.scope = func(context.Context) *sentinelv1.ScopeClientInfo { return nil }
	d.isDesktop = func(peer) bool { return false }
	d.packages = &fakePackages{script: "true", updated: func() (bool, error) { return true, nil }}
	if set != nil {
		set(d)
	}
	run, err := os.MkdirTemp("", "wfd") // a socket's path is short
	if err != nil {
		c.t.Fatal(err)
	}
	v.socket = filepath.Join(run, "s")
	ctx, cancel := context.WithCancel(c.t.Context())
	over := make(chan struct{})
	go func() {
		defer close(over)
		v.done <- d.run(ctx, func() (*net.UnixListener, error) { return listen(v.socket) })
	}()
	v.end = func() { cancel(); <-over }
	c.t.Cleanup(func() { v.end(); os.RemoveAll(run) })
	return v
}

// eventually waits for something that other goroutines do.
func eventually(t *testing.T, what string, f func() bool) {
	t.Helper()
	for end := time.Now().Add(15 * time.Second); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
		if f() {
			return
		}
	}
	t.Fatalf("it never happened: %s", what)
}
