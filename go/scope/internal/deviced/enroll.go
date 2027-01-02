// SPDX-License-Identifier: Apache-2.0

//go:build linux

package deviced

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
	"unicode"

	"github.com/Work-Fort/Scope/go/scope/internal/deviceipc"
	"github.com/Work-Fort/Scope/go/scope/internal/wire/sentinelv1"
)

// Unit is the service that runs from the start of an enrolled computer.
const Unit = "workfort-device.service"

// What enrolling ends with, other than a mistake of this computer.
var (
	ErrBadCode     = errors.New("the code is wrong, expired or used")
	ErrUnreachable = errors.New("no usable answer from the Fort")
	ErrDeclined    = errors.New("the person didn't agree")
	// ErrChecking: the Fort may have enrolled the computer. The service finds out.
	ErrChecking = errors.New("not known yet whether the Fort took it")
)

// ManagedError: a Fort manages the computer, and has to release it first.
type ManagedError struct{ Fort string }

func (e ManagedError) Error() string { return "managed by " + e.Fort }

// Enroller enrolls this computer. Root only.
type Enroller struct {
	store   store
	client  *client
	machine *machine
	// service runs systemctl with an action for Unit.
	service func(ctx context.Context, action string) error
	// Ask shows who gets control, and is true when the person agrees. nil: they agreed
	// before, in the app's protected window.
	Ask func(fort string) bool
	// Checking is called once, when the connection was lost after the Fort was told.
	Checking func(fort string)
	// Patience is how long to find out then, before that is left to the service. 0: until
	// the context ends.
	Patience time.Duration
}

// NewEnroller is for the folder that the service has on every computer.
func NewEnroller() *Enroller {
	return &Enroller{store: store{stateDir}, client: newClient(transport(nil), wallClock), machine: thisMachine(), service: systemctl}
}

func transport(roots *tls.Config) http.RoundTripper {
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.TLSClientConfig = roots
	return t
}

// codeAlphabet has no I, L, O and U.
const codeAlphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

// cleanCode is a code as it is signed, or "" if it can't be one.
func cleanCode(s string) string {
	s = strings.Map(func(c rune) rune {
		if c == '-' || unicode.IsSpace(c) {
			return -1
		}
		return c
	}, strings.ToUpper(s))
	if len(s) != 12 || strings.Trim(s, codeAlphabet) != "" {
		return ""
	}
	return s
}

// clean is a name from elsewhere for a terminal or a window: on one line, and without
// characters that change what stands around it.
func clean(name string) string {
	name = strings.Map(func(c rune) rune {
		if unicode.IsControl(c) || unicode.Is(unicode.Cf, c) || c == '\u2028' || c == '\u2029' {
			return -1
		}
		return c
	}, name)
	if r := []rune(strings.TrimSpace(name)); len(r) > 100 {
		return string(r[:100])
	}
	return strings.TrimSpace(name)
}

// Managed is the name of the Fort that manages this computer, or "". It takes no lock, so
// it also answers while the service runs.
func (n *Enroller) Managed() (string, error) {
	e, _, err := n.store.enrollment()
	if err != nil || e == nil || e.Phase != enrolled {
		return "", err
	}
	return e.FortName, nil
}

// Enroll does all three steps, and gives the name of the Fort that manages the computer now.
func (n *Enroller) Enroll(ctx context.Context, req deviceipc.EnrollRequest) (string, error) {
	if fort, err := n.Managed(); err != nil {
		return "", err
	} else if fort != "" {
		return "", ManagedError{fort}
	}
	unlock, err := n.store.lock()
	if errors.Is(err, errBusy) {
		// The service runs: it finishes an enrollment, or a release.
		if e, _, _ := n.store.enrollment(); e != nil && e.Phase == pending {
			return e.FortName, ErrChecking
		}
		return "", ErrUnreachable
	}
	if err != nil {
		return "", err
	}
	fort, start, err := n.enroll(ctx, req)
	unlock()
	if start {
		// It needs the lock. The computer's next start would start it too.
		if failed := n.service(context.WithoutCancel(ctx), "start"); failed != nil {
			log.Printf("%s doesn't start: %v", Unit, failed)
		}
	}
	return fort, err
}

func (n *Enroller) enroll(ctx context.Context, req deviceipc.EnrollRequest) (fort string, start bool, err error) {
	if done, fort, err := n.before(ctx); done {
		return fort, errors.Is(err, ErrChecking) || errors.As(err, new(ManagedError)), err
	}
	code := cleanCode(req.Code)
	if code == "" {
		return "", false, ErrBadCode
	}
	base, err := endpoint(req.Host)
	if err != nil {
		return "", false, fmt.Errorf("%w: %w", ErrUnreachable, err)
	}
	key, err := newSoftwareKey()
	if err != nil {
		return "", false, err
	}
	host, _ := os.Hostname()
	c, err := n.client.claim(ctx, base, key, code, host, n.machine.formFactor())
	if err != nil {
		if refused(err, "enrollment_code_invalid") || refused(err, "claim_expired") {
			return "", false, ErrBadCode
		}
		return "", false, fmt.Errorf("%w: %w", ErrUnreachable, err)
	}
	e, err := claimed(c, thumbprint(key), base)
	if err != nil {
		return "", false, err
	}
	if req.FortID != "" && e.FortID != req.FortID {
		return "", false, errors.New("another Fort than the chosen one answered")
	}
	if n.Ask != nil && !n.Ask(e.FortName) {
		return "", false, ErrDeclined
	}
	// From here on the Fort may have it, whatever happens to this process.
	if err := n.store.begin(e, key); err != nil {
		return "", false, errors.Join(err, n.store.end())
	}
	if err := n.service(ctx, "enable"); err != nil {
		return "", false, errors.Join(fmt.Errorf("%s can't be turned on: %w", Unit, err), n.store.end())
	}
	return n.finish(ctx, e, key)
}

// before sees to an enrollment that isn't over. done: there is nothing to enroll in now.
func (n *Enroller) before(ctx context.Context) (done bool, fort string, err error) {
	e, key, err := n.store.enrollment()
	switch {
	case err != nil:
		return true, "", err
	case e == nil:
		return false, "", nil
	case e.Phase == enrolled:
		return true, "", ManagedError{e.FortName}
	case e.Phase == released:
		if err := acknowledge(ctx, n.client, n.store, e, key); err != nil {
			return true, "", fmt.Errorf("%w: %w", ErrUnreachable, err)
		}
		return false, "", nil
	}
	fort, _, err = n.finish(ctx, e, key)
	if errors.Is(err, ErrBadCode) {
		return n.before(ctx) // the earlier one came to nothing, or was released since
	}
	if err == nil {
		err = ManagedError{fort}
	}
	return true, fort, err
}

// claimed checks what the Fort binds the computer to.
func claimed(c *sentinelv1.ClaimEnrollmentResponse, thumbprint, base string) (*enrollment, error) {
	b := c.GetBinding()
	e := &enrollment{Phase: pending, FortID: b.GetFortId(), FortName: clean(c.FortDisplayName), DeviceID: b.GetDeviceId(), Generation: b.GetEnrollmentGeneration(),
		Thumbprint: thumbprint, Endpoint: base, Claim: c.ClaimId, Challenge: c.Challenge, ClaimEnds: sentinelv1.Time(c.ExpiresAt)}
	if c.SentinelEndpoint != "" {
		next, err := endpoint(c.SentinelEndpoint)
		if err != nil {
			return nil, fmt.Errorf("%w: it names another address that can't be used", ErrUnreachable)
		}
		e.Endpoint = next
	}
	if e.FortName == "" {
		if u, err := url.Parse(base); err == nil {
			e.FortName = u.Host
		}
	}
	if e.Claim == "" || e.FortID == "" || e.DeviceID == "" || e.Generation < 1 || len(e.Challenge) < 32 || !sentinelv1.Equal(b, e.binding()) {
		return nil, fmt.Errorf("%w: the claim is for something else", ErrUnreachable)
	}
	return e, nil
}

// finish confirms, until it is certain whether the computer is enrolled.
func (n *Enroller) finish(ctx context.Context, e *enrollment, key deviceKey) (fort string, start bool, err error) {
	if n.Patience > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, n.Patience)
		defer cancel()
	}
	for try := 0; ; try++ {
		known, err := settle(ctx, n.client, n.store, e, key)
		if known {
			if err != nil {
				return "", false, err
			}
			if e.Phase != enrolled {
				_ = n.service(context.WithoutCancel(ctx), "disable")
				return "", false, ErrBadCode
			}
			return e.FortName, true, n.store.publish(managedStatus(e, sentinelv1.DeviceOnline))
		}
		if try == 0 {
			if err := n.store.publish(managedStatus(e, sentinelv1.DeviceUnspecified)); err != nil {
				log.Print(err)
			}
			if n.Checking != nil {
				n.Checking(e.FortName)
			}
		}
		if !pause(ctx, backoff(try)) {
			return e.FortName, true, ErrChecking
		}
	}
}

// settle asks once whether a pending enrollment is one. Only an answer of the Fort makes it
// known. Afterwards the enrollment is enrolled or released, or there is none any more.
func settle(ctx context.Context, c *client, s store, e *enrollment, key deviceKey) (known bool, err error) {
	answer, err := c.confirm(ctx, e, key)
	if err == nil {
		err = e.take(answer.Credential)
	}
	if err != nil {
		var no *refusal
		if !errors.As(err, &no) || no.code == "" {
			return false, err
		}
		// The claim is over. Whether it became an enrollment shows with its key.
		release, err := renew(ctx, c, e, key)
		switch {
		case refused(err, "device_proof_invalid"):
			e.Phase = ""
			return true, s.end()
		case err != nil:
			return false, err
		case release:
			e.Phase = released
			return true, s.save(enrollmentFile, e)
		}
	} else if name := clean(answer.FortDisplayName); name != "" {
		e.FortName = name
	}
	e.Phase, e.Claim, e.Challenge, e.ClaimEnds = enrolled, "", nil, time.Time{}
	return true, s.save(enrollmentFile, e)
}

// renew gets a new credential, or hears that the Fort released the computer.
func renew(ctx context.Context, c *client, e *enrollment, key deviceKey) (release bool, err error) {
	var out sentinelv1.RenewDeviceCredentialResponse
	if err := c.call(ctx, e, key, renewPath, "", &sentinelv1.RenewDeviceCredentialRequest{}, &out); err != nil {
		return false, err
	}
	if r := out.GetRelease(); r != nil {
		if r.EnrollmentGeneration != e.Generation {
			return false, errors.New("the release is for another enrollment")
		}
		return true, nil
	}
	return false, e.take(out.GetCredential())
}

// acknowledge ends a released enrollment. The key stays until the Fort has answered.
func acknowledge(ctx context.Context, c *client, s store, e *enrollment, key deviceKey) error {
	if err := s.wipe(); err != nil {
		return err
	}
	var out sentinelv1.ReleaseAckResponse
	if err := c.call(ctx, e, key, ackPath, "", &sentinelv1.ReleaseAckRequest{EnrollmentGeneration: e.Generation}, &out); err != nil {
		return err
	}
	if out.State != sentinelv1.DeviceReleased {
		return errors.New("the Fort didn't take the acknowledgement")
	}
	return s.end()
}

func managedStatus(e *enrollment, state sentinelv1.DeviceState) *sentinelv1.LocalDeviceStatus {
	return &sentinelv1.LocalDeviceStatus{FortId: e.FortID, FortDisplayName: e.FortName, DeviceId: e.DeviceID, State: state}
}

// backoff is the time before the next try: 1 second, then twice as long, up to 5 minutes.
func backoff(try int) time.Duration {
	return min(time.Second<<min(try, 10), 5*time.Minute)
}

func pause(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}
