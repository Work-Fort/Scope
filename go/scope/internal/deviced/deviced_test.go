// SPDX-License-Identifier: Apache-2.0

//go:build linux

package deviced

import (
	"bufio"
	"bytes"
	"errors"
	"io/fs"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/deviceipc"
	"github.com/Work-Fort/Scope/go/scope/internal/wire/sentinelv1"
)

func enroll(t *testing.T, c *computer, s *sentinel) {
	t.Helper()
	e, actions := c.enroller(s)
	e.Ask = func(fort string) bool { return fort == "Home Fort" }
	if fort, err := e.Enroll(t.Context(), deviceipc.EnrollRequest{Host: s.host(), Code: "7k3m-9qwx 2rtb"}); err != nil || fort != "Home Fort" {
		t.Fatal(fort, err)
	}
	if !slices.Equal(*actions, []string{"enable", "start"}) {
		t.Error(*actions)
	}
}

// files are those that the service has on this computer, but its lock and folders.
func (c *computer) files() (out []string) {
	_ = filepath.WalkDir(c.dir.dir, func(p string, d fs.DirEntry, _ error) error {
		if !d.IsDir() && d.Name() != "lock" {
			out = append(out, strings.TrimPrefix(p, c.dir.dir+"/"))
		}
		return nil
	})
	return out
}

// The Fort has authority exactly from an agreed enrollment until it releases the computer.
func TestEnrollmentAuthorityLifecycle(t *testing.T) {
	t.Parallel()
	t.Run("whole", func(t *testing.T) {
		t.Parallel()
		c, s := newComputer(t), newSentinel(t)

		// Nobody agreed: nothing stays, and the Fort wasn't told.
		e, _ := c.enroller(s)
		e.Ask = func(string) bool { return false }
		if _, err := e.Enroll(t.Context(), deviceipc.EnrollRequest{Host: s.host(), Code: testCode}); !errors.Is(err, ErrDeclined) {
			t.Fatal(err)
		}
		s.do(func() {
			if s.enrolled {
				t.Error("the Fort has a computer that nobody agreed to")
			}
		})
		if f := c.files(); len(f) != 0 {
			t.Error(f)
		}
		// Its code was used by that.
		if _, err := e.Enroll(t.Context(), deviceipc.EnrollRequest{Host: s.host(), Code: testCode}); !errors.Is(err, ErrBadCode) {
			t.Error(err)
		}
		s.do(func() { s.codes[testCode] = true })
		enroll(t, c, s)

		// The key and the credential are root's alone. Everybody may read the status.
		for _, name := range []string{keyFile, enrollmentFile} {
			if info, err := os.Stat(c.dir.private(name)); err != nil || info.Mode().Perm() != 0o600 {
				t.Error(name, info, err)
			}
		}
		if info, err := os.Stat(c.dir.private("")); err != nil || info.Mode().Perm() != 0o700 {
			t.Error(info, err)
		}
		public, err := os.ReadFile(filepath.Join(c.dir.dir, statusName))
		if err != nil || !bytes.Contains(public, []byte("Home Fort")) || bytes.Contains(public, []byte(s.credential)) {
			t.Errorf("%s %v", public, err)
		}

		// One Fort at a time.
		other := newSentinel(t)
		e, _ = c.enroller(other)
		var managed ManagedError
		if _, err := e.Enroll(t.Context(), deviceipc.EnrollRequest{Host: other.host(), Code: testCode}); !errors.As(err, &managed) || managed.Fort != "Home Fort" {
			t.Error(err)
		}
		other.do(func() {
			if len(other.requests) != 0 {
				t.Error(other.requests)
			}
		})

		v := c.serve(s, nil)
		eventually(t, "check-in", func() (ok bool) { s.do(func() { ok = len(s.checkIns) > 0 }); return })
		s.do(func() {
			f := s.checkIns[0].Facts
			if f.BootId != "boot-1" || f.OsPrettyName != "Fedora Linux 45" || f.OsFamily != sentinelv1.OsFedora || f.BootTime.AsTime().Unix() != 1798850000 || f.KernelVersion != "6.18.4" || f.Arch != "x86_64" ||
				f.DaemonVersion != Version || !f.GetSupportsPartialSecurityUpdates() || f.ReportedFormFactor != sentinelv1.FormFactorLaptop || f.DiskUsage.GetTotalBytes() != 3 || len(f.LocalActiveSessions) != 0 || f.ScopeClient != nil {
				t.Error(f)
			}
			if p := s.checkIns[0].ReportedPosture; p.DiskEncryptionState != sentinelv1.DiskUnspecified || p.Tpm2State != 0 {
				t.Error("what isn't known is said as if it were:", p)
			}
		})

		// A credential that isn't taken any more is renewed.
		s.do(func() { s.credential = "another"; s.checkIns = nil })
		eventually(t, "check-in with a new credential", func() (ok bool) { s.do(func() { ok = len(s.checkIns) > 0 }); return })

		// Without a connection the enrollment stays, whatever a gateway says.
		s.do(func() { s.down = true })
		eventually(t, "offline", func() bool { return !v.isOnline() })
		s.do(func() { s.down = false })
		v.end()
		if f := c.files(); !slices.Contains(f, "private/"+keyFile) {
			t.Error(f)
		}

		// Another start of the computer, and then the release.
		v = c.serve(s, nil)
		eventually(t, "online", v.isOnline)
		s.do(func() { s.released = true })
		select {
		case err := <-v.done:
			if err != nil {
				t.Error(err)
			}
		case <-time.After(15 * time.Second):
			t.Fatal("the service goes on after the release")
		}
		s.do(func() {
			if !s.acked {
				t.Error("the Fort didn't hear that it is done")
			}
		})
		if f := c.files(); len(f) != 0 {
			t.Error("left of the Fort:", f)
		}

		// Then another Fort may.
		enroll(t, c, other)
	})
	t.Run("lost answer", func(t *testing.T) {
		t.Parallel()
		c, s := newComputer(t), newSentinel(t)
		s.dropConfirm = 1
		e, _ := c.enroller(s)
		checking := 0
		e.Checking = func(string) { checking++ }
		if fort, err := e.Enroll(t.Context(), deviceipc.EnrollRequest{Host: s.host(), Code: testCode}); err != nil || fort != "Home Fort" || checking != 1 {
			t.Error(fort, err, checking)
		}
	})
	t.Run("the service finds out", func(t *testing.T) {
		t.Parallel()
		c, s := newComputer(t), newSentinel(t)
		s.dropConfirm = 1
		e, actions := c.enroller(s)
		e.Patience = 100 * time.Millisecond
		if _, err := e.Enroll(t.Context(), deviceipc.EnrollRequest{Host: s.host(), Code: testCode}); !errors.Is(err, ErrChecking) || !slices.Equal(*actions, []string{"enable", "start"}) {
			t.Fatal(err, *actions)
		}
		s.do(func() { s.claim = "" }) // it is over by now, but the Fort took it
		v := c.serve(s, nil)
		eventually(t, "online", v.isOnline)
	})
	t.Run("the Fort didn't take it", func(t *testing.T) {
		t.Parallel()
		c, s := newComputer(t), newSentinel(t)
		e, _ := c.enroller(s)
		e.Ask = func(string) bool { s.do(func() { s.claim = "" }); return true }
		if _, err := e.Enroll(t.Context(), deviceipc.EnrollRequest{Host: s.host(), Code: testCode}); !errors.Is(err, ErrBadCode) {
			t.Error(err)
		}
		if f := c.files(); len(f) != 0 {
			t.Error(f)
		}
	})
	t.Run("wrong clock", func(t *testing.T) {
		t.Parallel()
		c, s := newComputer(t), newSentinel(t)
		s.skew = 3 * time.Hour
		enroll(t, c, s)
		v := c.serve(s, nil)
		eventually(t, "online", v.isOnline)
	})
	t.Run("another Fort answers", func(t *testing.T) {
		t.Parallel()
		c, s := newComputer(t), newSentinel(t)
		e, _ := c.enroller(s)
		if _, err := e.Enroll(t.Context(), deviceipc.EnrollRequest{Host: s.host(), Code: testCode, FortID: "fort_work"}); err == nil || len(c.files()) != 0 {
			t.Error(err, c.files())
		}
	})
	t.Run("https only", func(t *testing.T) {
		t.Parallel()
		for host, want := range map[string]string{"home.example": "https://home.example", " https://home.example:8443/ ": "https://home.example:8443",
			"http://home.example": "", "home.example/x": "", "me@home.example": "", "": "", "home.example?x": ""} {
			if got, err := endpoint(host); got != want || (err == nil) != (want != "") {
				t.Errorf("%q: %q, %v", host, got, err)
			}
		}
	})
}

// Updates run with nobody signed in, at most once, and count as done only when that shows.
func TestManagedUpdateNoLogin(t *testing.T) {
	t.Parallel()
	full := `{"full_upgrade":{}}`
	yes := func() (bool, error) { return true, nil }
	ready := func(t *testing.T) (*computer, *sentinel) {
		c, s := newComputer(t), newSentinel(t)
		enroll(t, c, s)
		return c, s
	}
	t.Run("done", func(t *testing.T) {
		t.Parallel()
		c, s := ready(t)
		s.order("dop_1", normalized(t, full))
		p := &fakePackages{script: "echo installing; echo problem >&2; head -c 200000 /dev/zero | tr '\\0' x", updated: yes}
		c.serve(s, func(d *daemon) { d.packages = p })
		eventually(t, "success", func() bool { return s.last("dop_1").GetState() == sentinelv1.OperationSucceeded })
		eventually(t, "all output", func() (ok bool) { s.do(func() { ok = len(s.output["dop_1"]) >= 200019 }); return })
		r := s.last("dop_1")
		if r.Verification.GetOutcome() != sentinelv1.VerificationPassed || r.GetExitCode() != 0 || r.PreBootId != "boot-1" {
			t.Error(r)
		}
		s.do(func() {
			if out := s.output["dop_1"]; !bytes.HasPrefix(out, []byte("installing\nproblem\n")) || len(out) != 200019 {
				t.Errorf("%d %.40q", len(out), out)
			}
			for _, in := range s.checkIns {
				if len(in.Facts.LocalActiveSessions) != 0 {
					t.Error("somebody is signed in")
				}
			}
			if p.updates != 1 || len(s.claims) != 1 {
				t.Error(p.updates, len(s.claims))
			}
		})
	})
	t.Run("exit 0 isn't enough", func(t *testing.T) {
		t.Parallel()
		c, s := ready(t)
		s.order("dop_1", normalized(t, full))
		c.serve(s, func(d *daemon) {
			d.packages = &fakePackages{script: "true", updated: func() (bool, error) { return false, nil }}
		})
		eventually(t, "failure", func() bool { return s.last("dop_1").GetState() == sentinelv1.OperationFailed })
		if r := s.last("dop_1"); r.FailureReason != sentinelv1.FailureVerificationFailed || r.Verification.GetOutcome() != sentinelv1.VerificationFailed {
			t.Error(r)
		}
	})
	t.Run("full disk", func(t *testing.T) {
		t.Parallel()
		c, s := ready(t)
		s.order("dop_1", normalized(t, full))
		c.serve(s, func(d *daemon) {
			d.packages = &fakePackages{script: "echo 'write error: No space left on device'; exit 1", updated: yes}
		})
		eventually(t, "failure", func() bool { return s.last("dop_1").GetState() == sentinelv1.OperationFailed })
		if r := s.last("dop_1"); r.FailureReason != sentinelv1.FailureDiskFull || r.GetExitCode() != 1 || r.Verification != nil {
			t.Error(r)
		}
	})
	t.Run("nobody can tell", func(t *testing.T) {
		t.Parallel()
		c, s := ready(t)
		s.order("dop_1", normalized(t, full))
		s.order("dop_2", normalized(t, full))
		p := &fakePackages{script: "true", updated: func() (bool, error) { return false, errors.New("the database is locked") }}
		v := c.serve(s, func(d *daemon) { d.packages = p })
		eventually(t, "uncertain", func() bool { return s.last("dop_1").GetState() == sentinelv1.OperationUncertain })
		v.end()
		p.updated = yes
		// It is looked at again, and not run again. Nothing else ran meanwhile.
		if p.updates != 1 || s.last("dop_2") != nil {
			t.Error(p.updates, s.last("dop_2"))
		}
		c.serve(s, func(d *daemon) { d.packages = p })
		eventually(t, "both", func() bool {
			return s.last("dop_1").GetState() == sentinelv1.OperationSucceeded && s.last("dop_2").GetState() == sentinelv1.OperationSucceeded
		})
		if p.updates != 2 {
			t.Error(p.updates)
		}
	})
	t.Run("the service restarts meanwhile", func(t *testing.T) {
		t.Parallel()
		c, s := ready(t)
		flag := filepath.Join(t.TempDir(), "flag")
		s.order("dop_1", normalized(t, full))
		p := &fakePackages{script: "echo one; until [ -e " + flag + " ]; do sleep 0.05; done; echo two", updated: yes}
		t.Cleanup(func() { _ = os.WriteFile(flag, nil, 0o600) })
		v := c.serve(s, func(d *daemon) { d.packages = p })
		eventually(t, "output", func() (ok bool) { s.do(func() { ok = len(s.output["dop_1"]) > 0 }); return })
		v.end()
		c.serve(s, func(d *daemon) { d.packages = p })
		time.Sleep(300 * time.Millisecond)
		if got := s.last("dop_1").GetState(); got != sentinelv1.OperationRunning {
			t.Error(got)
		}
		_ = os.WriteFile(flag, nil, 0o600)
		eventually(t, "success", func() bool { return s.last("dop_1").GetState() == sentinelv1.OperationSucceeded })
		eventually(t, "all output", func() (ok bool) { s.do(func() { ok = string(s.output["dop_1"]) == "one\ntwo\n" }); return })
		if p.updates != 1 {
			t.Error(p.updates)
		}
	})
	t.Run("restart", func(t *testing.T) {
		t.Parallel()
		c, s := ready(t)
		s.order("dop_1", normalized(t, full))
		s.onResult = func(r *sentinelv1.ReportResultRequest) *sentinelv1.RestartNotice {
			if r.State != sentinelv1.OperationWaitingForRestart {
				return nil
			}
			return &sentinelv1.RestartNotice{NoticeId: "rno_1", OperationId: "dop_1", Reason: "New kernel", ScheduledAt: sentinelv1.At(time.Now())}
		}
		p := &fakePackages{script: "true", updated: yes, old: true}
		v := c.serve(s, func(d *daemon) { d.packages = p })
		select {
		case <-v.reboots:
		case <-time.After(15 * time.Second):
			t.Fatal("no restart with nobody signed in")
		}
		v.end()
		if got := s.last("dop_1"); got.State != sentinelv1.OperationWaitingForRestart || !got.RebootRequired {
			t.Error(got)
		}
		s.do(func() { s.notices = nil })
		c.boot("boot-2")
		c.serve(s, func(d *daemon) { d.packages = p })
		eventually(t, "success", func() bool { return s.last("dop_1").GetState() == sentinelv1.OperationSucceeded })
		if r := s.last("dop_1"); r.PreBootId != "boot-1" || r.PostBootId != "boot-2" || !r.RebootRequired {
			t.Error(r)
		}
	})
	t.Run("lost what ran", func(t *testing.T) {
		t.Parallel()
		c, s := ready(t)
		s.order("dop_1", normalized(t, full))
		s.claims = append(s.claims, &sentinelv1.ClaimActionRequest{OperationId: "dop_1"})
		p := &fakePackages{script: "true", updated: yes}
		c.serve(s, func(d *daemon) { d.packages = p })
		eventually(t, "success", func() bool { return s.last("dop_1").GetState() == sentinelv1.OperationSucceeded })
		if p.updates != 0 {
			t.Error("it ran again")
		}
	})
	t.Run("an unknown operation blocks", func(t *testing.T) {
		t.Parallel()
		c, s := ready(t)
		s.reconcile = []string{"dop_0"}
		s.order("dop_1", normalized(t, full))
		c.serve(s, nil)
		eventually(t, "check-ins", func() (ok bool) { s.do(func() { ok = len(s.checkIns) > 1 }); return })
		s.do(func() {
			if len(s.claims) != 0 {
				t.Error("it took another operation")
			}
		})
	})
}

// A Fort does only what the contract names, and nobody here can do anything about that.
func TestManagedActionScope(t *testing.T) {
	t.Parallel()
	c, s := newComputer(t), newSentinel(t)
	enroll(t, c, s)
	p := &fakePackages{script: "true", updated: func() (bool, error) { return true, nil }, arch: true}
	s.order("managed", normalized(t, `{"managed":{}}`))
	s.order("part", normalized(t, `{"targeted_update":{"package_names":["openssl"]}}`))
	s.order("option", normalized(t, `{"diagnostic":{"kind":"DIAGNOSTIC_KIND_PACKAGE_VERSIONS","package_names":["--eval=x"]}}`))
	s.order("question", normalized(t, `{"diagnostic":{"kind":"DIAGNOSTIC_KIND_PACKAGE_VERSIONS","package_names":["openssl"]}}`))
	s.order("other", normalized(t, `{"full_upgrade":{}}`))
	s.do(func() { s.pending[4].NormalizedActionSha256 = strings.Repeat("0", 64) })
	v := c.serve(s, func(d *daemon) { d.packages = p })
	for _, id := range []string{"managed", "part", "option"} {
		eventually(t, id, func() bool { return s.last(id).GetState() == sentinelv1.OperationFailed })
		if st := s.states(id); !slices.Equal(st, []sentinelv1.DeviceOperationState{sentinelv1.OperationFailed}) {
			t.Error(id, st)
		}
	}
	eventually(t, "answer", func() (ok bool) { s.do(func() { ok = string(s.output["question"]) == "openssl\n" }); return })
	s.do(func() {
		if p.updates != 0 || slices.ContainsFunc(s.claims, func(c *sentinelv1.ClaimActionRequest) bool { return c.OperationId == "other" }) {
			t.Error("an action that doesn't match its digest was taken")
		}
	})

	t.Run("dnf", func(t *testing.T) {
		for text, want := range map[string]string{
			`{"full_upgrade":{}}`:                                 "dnf --assumeyes upgrade --refresh",
			`{"targeted_update":{"security_only":true}}`:          "dnf --assumeyes upgrade --refresh --security",
			`{"targeted_update":{"package_names":["a+b","c"]}}`:   "dnf --assumeyes upgrade --refresh a+b c",
			`{"targeted_update":{"advisory_ids":["CVE-2026-1"]}}`: "dnf --assumeyes upgrade --refresh --cves=CVE-2026-1",
			`{"targeted_update":{}}`:                              "",
			`{"targeted_update":{"package_names":["-x"]}}`:        "",
			`{"targeted_update":{"package_names":["/etc/x"]}}`:    "",
			`{"targeted_update":{"package_names":["@core"]}}`:     "",
			`{"targeted_update":{"package_names":["a*"]}}`:        "",
			`{"targeted_update":{"advisory_ids":["a,b"]}}`:        "",
			`{"restart":{}}`: "",
		} {
			argv, err := dnf{}.update(normalized(t, text))
			if err != nil {
				argv = nil
			}
			if got := strings.Join(argv, " "); got != want {
				t.Errorf("%s: %q, %v", text, got, err)
			}
		}
	})
	t.Run("pacman", func(t *testing.T) {
		if _, err := (pacman{}).update(normalized(t, `{"targeted_update":{"package_names":["openssl"]}}`)); err == nil {
			t.Error("Arch gets partial updates")
		}
		if argv, err := (pacman{}).update(normalized(t, `{"full_upgrade":{}}`)); err != nil || strings.Join(argv, " ") != "pacman --sync --refresh --sysupgrade --noconfirm" {
			t.Error(argv, err)
		}
	})
	t.Run("socket", func(t *testing.T) {
		for _, line := range []string{`{"release":{}}`, `{"unenroll":true}`, `{"action":{"full_upgrade":{}}}`, `{"notice_id":"x","choice":"RESTART_CHOICE_RESTART_NOW","cancel":true}`, "GET / HTTP/1.1", strings.Repeat("x", 10000)} {
			conn, r := v.look()
			if st := read(t, r); st.GetFortDisplayName() != "Home Fort" || st.State == 0 {
				t.Error(st)
			}
			_, _ = conn.Write([]byte(line + "\n"))
			_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
			for {
				if _, err := r.ReadString('\n'); errors.Is(err, os.ErrDeadlineExceeded) {
					t.Errorf("%.40s is taken", line)
				} else if err == nil {
					continue
				}
				break
			}
		}
		if !v.isOnline() || !slices.Contains(c.files(), "private/"+keyFile) {
			t.Error("the enrollment suffered")
		}
		select {
		case <-v.reboots:
			t.Error("the computer restarted")
		default:
		}
	})
}

// look opens the socket as the app does.
func (v *service) look() (net.Conn, *bufio.Reader) {
	v.t.Helper()
	var conn net.Conn
	eventually(v.t, "the socket", func() (ok bool) { var err error; conn, err = net.Dial("unix", v.socket); return err == nil })
	v.t.Cleanup(func() { conn.Close() })
	return conn, bufio.NewReader(conn)
}

func read(t *testing.T, r *bufio.Reader) *sentinelv1.LocalDeviceStatus {
	t.Helper()
	line, err := r.ReadBytes('\n')
	if err != nil {
		t.Fatal(err)
	}
	st := new(sentinelv1.LocalDeviceStatus)
	if err := sentinelv1.DecodeStrict(line, st); err != nil {
		t.Fatalf("%s: %v", line, err)
	}
	return st
}

// A restart is announced, promises only what is true, and waits as long as it may.
func TestManagedRestartNotice(t *testing.T) {
	t.Parallel()
	notice := func(in, most time.Duration) *sentinelv1.RestartNotice {
		n := &sentinelv1.RestartNotice{NoticeId: "rno_1", OperationId: "dop_1", Reason: "Needed for a security update.", ScheduledAt: sentinelv1.At(time.Now().Add(in)), UrgentNoDeferral: most == 0}
		if most > 0 {
			n.DeferUntil = sentinelv1.At(time.Now().Add(most))
		}
		return n
	}
	start := func(t *testing.T, n *sentinelv1.RestartNotice, who []session, set func(*daemon)) (*computer, *sentinel, *service) {
		c, s := newComputer(t), newSentinel(t)
		enroll(t, c, s)
		c.signIn(who...)
		s.notices = []*sentinelv1.RestartNotice{n}
		return c, s, c.serve(s, set)
	}
	told := func(s *sentinel) (out []sentinelv1.NoticeDeliveryChannel) {
		s.do(func() {
			for _, in := range s.checkIns {
				for _, d := range in.NoticeDeliveries {
					out = append(out, d.DeliveryChannel)
				}
			}
		})
		return out
	}
	app := func(d *daemon) { d.isDesktop = func(p peer) bool { return p.uid == uint32(os.Getuid()) } }
	calm := func(t *testing.T, v *service) {
		t.Helper()
		select {
		case <-v.reboots:
			t.Error("the computer restarted")
		case <-time.After(300 * time.Millisecond):
		}
	}
	t.Run("desktop", func(t *testing.T) {
		t.Parallel()
		_, s, v := start(t, notice(time.Hour, 24*time.Hour), []session{me("wayland")}, app)
		_, r := v.look()
		var st *sentinelv1.LocalDeviceStatus
		for st = read(t, r); st.RestartNotice.GetDeliveryChannel() != sentinelv1.DeliveryDesktop; st = read(t, r) {
		}
		if st.State != sentinelv1.DeviceWaitingForRestart || st.RestartNotice.Reason != "Needed for a security update." {
			t.Error(st)
		}
		eventually(t, "told", func() bool { return slices.Contains(told(s), sentinelv1.DeliveryDesktop) })
		calm(t, v)
	})
	t.Run("terminal", func(t *testing.T) {
		t.Parallel()
		// Something else than the app at the socket doesn't count.
		_, s, v := start(t, notice(10*time.Minute, 0), []session{{uid: 1, user: "sam", class: "user", kind: "tty", tty: "pts/1", remote: true, state: "active"}}, nil)
		v.look()
		eventually(t, "told", func() bool { return len(told(s)) > 0 })
		if got := told(s); got[len(got)-1] != sentinelv1.DeliveryTerminalBestEffort {
			t.Error(got)
		}
		if text := <-v.walls; text != "Home Fort\nRestart in 10 minutes\nNeeded for a security update. Save your work now.\nThis one cannot wait." {
			t.Errorf("%q", text)
		}
	})
	t.Run("nobody", func(t *testing.T) {
		t.Parallel()
		_, s, v := start(t, notice(time.Hour, 24*time.Hour), nil, nil)
		eventually(t, "told", func() bool { return slices.Equal(told(s), []sentinelv1.NoticeDeliveryChannel{sentinelv1.DeliveryNone}) })
		calm(t, v)
	})
	decide := func(t *testing.T, v *service, line string) {
		conn, r := v.look()
		for st := read(t, r); st.RestartNotice == nil; st = read(t, r) {
		}
		if _, err := conn.Write([]byte(line + "\n")); err != nil {
			t.Error(err)
		}
	}
	t.Run("later", func(t *testing.T) {
		t.Parallel()
		until := time.Now().Add(4 * time.Hour).UTC().Truncate(time.Second)
		_, s, v := start(t, notice(time.Hour, 24*time.Hour), []session{me("wayland")}, app)
		decide(t, v, `{"notice_id":"rno_1","choice":"RESTART_CHOICE_DEFER","defer_until":"`+until.Format(time.RFC3339)+`"}`)
		eventually(t, "the Fort hears it", func() (ok bool) { s.do(func() { ok = len(s.decisions) == 1 }); return })
		eventually(t, "the new time", func() bool {
			v.mu.Lock()
			defer v.mu.Unlock()
			_, at := v.due()
			return at.Equal(until)
		})
		calm(t, v)
	})
	t.Run("not later", func(t *testing.T) {
		t.Parallel()
		_, s, v := start(t, notice(time.Hour, 0), []session{me("wayland")}, app)
		decide(t, v, `{"notice_id":"rno_1","choice":"RESTART_CHOICE_DEFER","defer_until":"`+time.Now().Add(2*time.Hour).UTC().Format(time.RFC3339)+`"}`)
		calm(t, v)
		s.do(func() {
			if len(s.decisions) != 0 {
				t.Error(s.decisions)
			}
		})
	})
	t.Run("now", func(t *testing.T) {
		t.Parallel()
		_, s, v := start(t, notice(time.Hour, 24*time.Hour), []session{me("x11")}, app)
		decide(t, v, `{"notice_id":"rno_1","choice":"RESTART_CHOICE_RESTART_NOW"}`)
		select {
		case <-v.reboots:
		case <-time.After(15 * time.Second):
			t.Fatal("no restart")
		}
		s.do(func() {
			if len(s.decisions) != 1 {
				t.Error(s.decisions)
			}
		})
	})
	t.Run("not from elsewhere", func(t *testing.T) {
		t.Parallel()
		away := me("tty")
		away.remote = true
		_, _, v := start(t, notice(time.Hour, 24*time.Hour), []session{away}, app)
		if os.Getuid() == 0 {
			t.Skip("root may")
		}
		decide(t, v, `{"notice_id":"rno_1","choice":"RESTART_CHOICE_RESTART_NOW"}`)
		calm(t, v)
	})
	t.Run("missed", func(t *testing.T) {
		t.Parallel()
		// The laptop slept past the time: a new notice, and no surprise.
		c, _, v := start(t, notice(-time.Hour, 0), []session{me("wayland")}, app)
		_, r := v.look()
		st := read(t, r)
		for ; st.RestartNotice == nil; st = read(t, r) {
		}
		if left := time.Until(st.RestartNotice.ScheduledAt.AsTime()); left < 14*time.Minute || left > 15*time.Minute {
			t.Error(left)
		}
		calm(t, v)
		// It is the same when nobody can tell who is signed in.
		c.mu.Lock()
		c.unsure = true
		c.mu.Unlock()
		v.nudge()
		calm(t, v)
	})
	t.Run("no word from the Fort", func(t *testing.T) {
		t.Parallel()
		_, s, v := start(t, notice(2*time.Second, 0), nil, nil)
		eventually(t, "the notice", func() bool { return len(told(s)) > 0 })
		s.do(func() { s.down = true })
		v.mu.Lock()
		v.contacted = time.Now().Add(-time.Hour)
		v.mu.Unlock()
		time.Sleep(2500 * time.Millisecond)
		calm(t, v)
	})
	t.Run("released", func(t *testing.T) {
		t.Parallel()
		_, s, v := start(t, notice(2*time.Second, 0), nil, nil)
		eventually(t, "the notice", func() bool { return len(told(s)) > 0 })
		s.do(func() { s.released = true })
		if err := <-v.done; err != nil {
			t.Error(err)
		}
		calm(t, v)
	})
}

// A stop of the service doesn't wait for an installation, which goes on.
func TestStopLeavesInstallation(t *testing.T) {
	t.Parallel()
	c, s := newComputer(t), newSentinel(t)
	enroll(t, c, s)
	done := filepath.Join(t.TempDir(), "done")
	s.order("dop_1", normalized(t, `{"full_upgrade":{}}`))
	v := c.serve(s, func(d *daemon) {
		d.packages = &fakePackages{script: "echo x; sleep 1; touch " + done, updated: func() (bool, error) { return true, nil }}
	})
	eventually(t, "output", func() (ok bool) { s.do(func() { ok = len(s.output["dop_1"]) > 0 }); return })
	before := time.Now()
	v.end()
	if d := time.Since(before); d > 800*time.Millisecond {
		t.Error("it waited", d)
	}
	eventually(t, "the installation ends", func() bool { _, err := os.Stat(done); return err == nil })
}

func TestScopeInfo(t *testing.T) {
	t.Parallel()
	for says, want := range map[string]string{"WorkFort v1.2.3 (direct download)": "v1.2.3 tarball", "WorkFort v1.2.3": "v1.2.3 aur", "Another 1": " ", "": " "} {
		i := scopeInfo(says, sentinelv1.OsArch)
		if got := i.GetScopeClientVersion() + " " + i.GetScopeInstallChannel(); got != want {
			t.Errorf("%q: %q", says, got)
		}
		if i.GetScopeVersionCurrency() != 0 {
			t.Error("it claims to know whether there is a newer one")
		}
	}
}
