// SPDX-License-Identifier: Apache-2.0

package hardwarekey

import (
	"cmp"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"path/filepath"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/netx"
	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// A renewal of CA certificates: prepared by the issuer, signed here one by one, each in a
// [Ceremony] of its own, and handed over together.
//
//   - Signed isn't delivered. Each certificate is on disk before the next one is signed,
//     bound to the operation, the generation and the digest of its entry.
//   - Before anything goes on, the issuer is asked for the operation again. It has to be
//     the same, and within the pins of this device.
//   - A key that was asked and whose certificate isn't on disk is never asked again for
//     that entry. The person has to start a new renewal once this one has ended.
//   - Whatever gets lost on the way to the issuer is settled by its status, or by sending
//     the same certificates again.

// RenewalRequest is the ID by which web content can open the renewal of its fort.
var RenewalRequest = RequestID{"certificate-renewal"}

const (
	// StatusPending: a renewal isn't finished, and isn't on the screen.
	StatusPending Status = "pending"
	// StatusInstalling: the issuer has every certificate, and installs them.
	StatusInstalling Status = "installing"
	// StatusPartialInstall: some certificates are installed or active, but not all.
	StatusPartialInstall Status = "partial_install"
)

var (
	// ErrInstalling: the issuer has the certificates, but isn't known to use them yet.
	ErrInstalling = Error{Code: string(StatusInstalling)}
	// ErrUploaded: every certificate is uploaded, and the CAs have yet to pick them up.
	// Nothing went wrong. For the page it is the same as ErrInstalling.
	ErrUploaded = Error{Code: string(StatusInstalling), Why: "uploaded"}
	// ErrPartialInstall: the issuer couldn't put all of the certificates to use.
	ErrPartialInstall = Error{Code: string(StatusPartialInstall)}
)

// RenewalOptions of a [Renewal]. All after Token is optional.
type RenewalOptions struct {
	Issuer  RenewalIssuer
	Journal *FileJournal
	Clock   Clock
	// Token signs the person in for the issuer's API only, and returns the access token.
	Token func(context.Context) (string, error)

	HTTP *http.Client
	// Polls is how often the status is read while the issuer installs, Every how long to
	// wait in between.
	Polls int
	Every time.Duration
	// FollowEvery is the wait of [Renewal.Follow].
	FollowEvery time.Duration
}

// Renewal is the connection to one issuer, and what is unfinished there.
type Renewal struct {
	ceremony *Ceremony
	issuer   RenewalIssuer
	journal  *FileJournal
	path     string
	clock    Clock
	sign     func(context.Context) (string, error)
	http     *http.Client
	polls    int
	every    time.Duration
	follow   time.Duration
	ctx      context.Context

	step    sync.Mutex // one step at a time
	signing sync.Mutex // one sign-in at a time

	mu      sync.Mutex
	rec     renewalRecord
	token   renewalToken
	follows bool      // the issuer's install, see Follow
	state   Status    // on the screen now, or ""
	current RequestID // the entry that is on the screen
	signer  string    // the ID of the key that is pinned for it
}

const (
	callLimit   = 30 * time.Second
	signInLimit = 5 * time.Minute
	tokenMargin = 30 // seconds
)

// NewRenewal reads what an earlier run left. ctx ends every call.
func NewRenewal(ctx context.Context, o RenewalOptions) (*Renewal, error) {
	if err := o.Issuer.Check(); err != nil {
		return nil, err
	}
	name := sha256.Sum256([]byte(o.Issuer.API + "\n" + o.Issuer.Issuer))
	r := &Renewal{issuer: o.Issuer, journal: o.Journal, clock: o.Clock, sign: o.Token, http: o.HTTP, polls: o.Polls, every: o.Every, follow: cmp.Or(o.FollowEvery, followEvery), ctx: ctx,
		path: filepath.Join(o.Journal.folder, hex.EncodeToString(name[:16])+".renewal.json")}
	if r.http == nil {
		r.http = netx.Client(callLimit)
	}
	if r.polls == 0 {
		r.polls, r.every = 30, 2*time.Second
	}
	var err error
	if r.rec, err = readRecord(r.path); err != nil {
		return nil, err
	}
	r.ceremony = New(renewalSource{r}, o.Journal, o.Clock, Pinned{Profiles: o.Issuer.Profiles})
	return r, nil
}

// Ceremony signs the entries that [Renewal.Next] returns.
func (r *Renewal) Ceremony() *Ceremony { return r.ceremony }

// Status is for web content: one word, without asking anyone.
func (r *Renewal) Status() Status {
	r.mu.Lock()
	state, current, rec := r.state, r.current, r.rec.clone()
	r.mu.Unlock()
	if state != "" {
		return state
	}
	if current.id == "" {
		for _, e := range rec.Entries {
			if len(e.Certificate) == 0 {
				current = e.request()
				break
			}
		}
	}
	if rec.OperationID != "" && current.id != "" {
		switch s := r.ceremony.Status(current); s {
		case StatusNone:
		case StatusCompleted: // only this entry
			return StatusPending
		default:
			return s
		}
	}
	switch {
	case rec.State != "":
		return rec.State
	case rec.OperationID != "":
		return StatusPending
	}
	return StatusNone
}

func (r *Renewal) set(state Status, current RequestID) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.state, r.current = state, current
}

func (r *Renewal) record() renewalRecord {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.rec.clone()
}

func (r *Renewal) save(rec renewalRecord) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if rec.NotAfter == 0 {
		rec.NotAfter = r.rec.NotAfter
	}
	if err := r.journal.writeRecord(r.path, rec); err != nil {
		return err
	}
	r.rec = rec
	return nil
}

// bearer is the token for the API. Only a new one replaces refused.
func (r *Renewal) bearer(ctx context.Context, refused string) (renewalToken, error) {
	r.signing.Lock()
	defer r.signing.Unlock()
	r.mu.Lock()
	t := r.token
	r.mu.Unlock()
	now := r.clock()
	if t.bearer != "" && t.bearer != refused && t.expires > now+tokenMargin {
		return t, nil
	}
	if ctx.Value(unattended{}) != nil {
		return t, Service("the sign-in for the renewal has ended")
	}
	ctx, cancel := context.WithTimeout(ctx, signInLimit)
	defer cancel()
	text, err := r.sign(ctx)
	if err != nil {
		if errors.Is(ctx.Err(), context.Canceled) {
			return t, ErrCancelled
		}
		return t, Service("the sign-in for the renewal failed")
	}
	if t, err = r.issuer.readToken(text, r.clock()); err != nil {
		return t, err
	}
	r.mu.Lock()
	r.token = t
	r.mu.Unlock()
	return t, nil
}

// call sends a message. All calls may be sent twice: the contract makes them safe to
// repeat, and none of them signs anything.
func (r *Renewal) call(ctx context.Context, method, path string, in, out wire.Message) (operator, error) {
	var body []byte
	if in != nil {
		var err error
		if body, err = wire.Encode(in); err != nil {
			return operator{}, Service("the request can't be written")
		}
	}
	t, err := r.bearer(ctx, "")
	if err != nil {
		return operator{}, err
	}
	limited, cancel := context.WithTimeout(ctx, callLimit)
	defer cancel()
	err = r.send(limited, t.bearer, method, path, body, out)
	var no refusal
	if errors.As(err, &no) && no.status == http.StatusUnauthorized && t.accepted {
		if t, err = r.bearer(ctx, t.bearer); err != nil {
			return operator{}, err
		}
		again, cancel := context.WithTimeout(ctx, callLimit)
		defer cancel()
		err = r.send(again, t.bearer, method, path, body, out)
	}
	if err == nil {
		r.mu.Lock()
		r.token.accepted = r.token.bearer == t.bearer
		r.mu.Unlock()
	}
	return t.operator, err
}

type hasStatus interface {
	wire.Message
	GetStatus() *wire.RenewalStatus
}

// ask is a call about the recorded operation. What comes back is that operation.
func (r *Renewal) ask(ctx context.Context, rec renewalRecord, method, path string, in wire.Message, out hasStatus) (*wire.RenewalStatus, error) {
	t, err := r.bearer(ctx, "")
	if err != nil {
		return nil, err
	}
	if t.operator != rec.Operator {
		return nil, Rejected("someone else started this renewal")
	}
	who, err := r.call(ctx, method, "/"+rec.OperationID+path, in, out)
	if err != nil {
		return nil, err
	}
	s := out.GetStatus()
	if err := r.issuer.checkOperation(s, who); err != nil {
		return nil, err
	}
	if !rec.matches(s.GetOperation()) {
		return nil, Stale("the issuer has another renewal under this ID")
	}
	// Once staged, only the certificates that were signed here count.
	for n, e := range s.GetEntries() {
		staged, local := e.GetStagedCertificateFingerprint(), rec.Entries[n].Certificate
		if staged != "" && len(local) > 0 && staged != sha256Text(local) {
			return nil, Rejected("the issuer has another certificate than the signed one")
		}
	}
	return s, nil
}

func (r *Renewal) status(ctx context.Context, rec renewalRecord) (*wire.RenewalStatus, error) {
	return r.ask(ctx, rec, http.MethodGet, "", nil, &wire.GetRenewalStatusResponse{})
}

// Next goes on until the person is needed, and returns the entry to sign, or done. An
// error ends it for now: calling it again starts from what is on disk and at the issuer.
func (r *Renewal) Next(ctx context.Context) (entry RequestID, done bool, err error) {
	r.step.Lock()
	defer r.step.Unlock()
	r.set(StatusWorking, RequestID{})
	entry, done, err = r.next(ctx)
	switch {
	case err != nil:
		e := settled(err)
		if e.Code == codeService && errors.Is(ctx.Err(), context.Canceled) {
			e = ErrCancelled
		}
		r.set(Status(e.Code), RequestID{})
		return RequestID{}, false, e
	case done:
		r.set(StatusCompleted, RequestID{})
	default:
		r.set("", entry)
	}
	return entry, done, nil
}

func settled(err error) Error {
	var no refusal
	if errors.As(err, &no) {
		return no.known()
	}
	return known(err, Service("it failed"))
}

func (r *Renewal) next(ctx context.Context) (RequestID, bool, error) {
	none := RequestID{}
	rec := r.record()
	var s *wire.RenewalStatus
	var err error
	if rec.OperationID == "" {
		if rec, s, err = r.prepare(ctx, rec); err != nil {
			return none, false, err
		}
	} else {
		s, err = r.status(ctx, rec)
		var no refusal
		if errors.As(err, &no) && no.code == wire.RenewalNotFound {
			// It can't be completed any more, by anyone here.
			return none, false, errors.Join(err, r.save(renewalRecord{State: Status(codeStale)}))
		}
		if err != nil {
			return none, false, err
		}
	}

	resumed := true
	if s.GetState() == wire.RenewalPending {
		checked := make([]*checkedCertificate, len(rec.Entries))
		// All of them before the first signature: they are only of use together.
		for n, e := range s.GetOperation().GetEntries() {
			request, profile, err := r.issuer.request(e)
			if err != nil {
				return none, false, err
			}
			if checked[n], err = checkCertificate(request, profile, r.clock()); err != nil {
				return none, false, err
			}
		}
		for n, e := range rec.Entries {
			if len(e.Certificate) > 0 {
				if err := checked[n].verify(e.Certificate); err != nil {
					return none, false, err
				}
				continue
			}
			switch entry, err := r.journal.Read(e.request()); {
			case err != nil:
				return none, false, err
			case entry != NoEntry: // the key was asked, and its certificate isn't here
				return none, false, ErrOutcomeUnknown
			}
			r.mu.Lock()
			r.signer = s.GetOperation().GetEntries()[n].GetExpectedKey().GetKeyId()
			r.mu.Unlock()
			return e.request(), false, nil
		}
		if s, err = r.complete(ctx, rec); err != nil {
			return none, false, err
		}
		resumed = false
	}
	return none, true, r.install(ctx, rec, s, resumed)
}

// prepare asks for a new operation, or for the one whose answer was lost.
func (r *Renewal) prepare(ctx context.Context, rec renewalRecord) (renewalRecord, *wire.RenewalStatus, error) {
	for {
		replay := rec.IdempotencyKey != ""
		if !replay {
			rec = renewalRecord{IdempotencyKey: rand.Text()}
			if err := r.save(rec); err != nil {
				return rec, nil, err
			}
		}
		in := &wire.PrepareRenewalRequest{Issuer: r.issuer.Issuer, IdempotencyKey: rec.IdempotencyKey}
		for _, p := range r.issuer.Profiles {
			in.Profiles = append(in.Profiles, p.Name)
		}
		var out wire.PrepareRenewalResponse
		who, err := r.call(ctx, http.MethodPost, "", in, &out)
		var no refusal
		if errors.As(err, &no) && no.code == wire.RenewalIdempotencyConflict && replay {
			rec = renewalRecord{} // the settings changed since
			continue
		}
		if err != nil {
			return rec, nil, err
		}
		s := out.GetStatus()
		if err := r.issuer.checkOperation(s, who); err != nil {
			return rec, nil, err
		}
		if replay && (s.GetState() == wire.RenewalClosed || s.GetState() == wire.RenewalCompleted) {
			rec = renewalRecord{} // it ended before anything was signed here
			continue
		}
		o := s.GetOperation()
		rec = renewalRecord{IdempotencyKey: rec.IdempotencyKey, Operator: who, OperationID: o.GetOperationId(), Generation: o.GetGeneration()}
		for _, e := range o.GetEntries() {
			rec.Entries = append(rec.Entries, renewalSigned{EntryID: e.GetEntryId(), EntryDigest: e.GetEntryDigest()})
		}
		return rec, s, r.save(rec)
	}
}

func (r *Renewal) deliver(ctx context.Context, rec renewalRecord) (*wire.RenewalStatus, error) {
	in := &wire.CompleteRenewalRequest{OperationId: rec.OperationID, Generation: rec.Generation}
	for _, e := range rec.Entries {
		in.Entries = append(in.Entries, &wire.RenewalSignedEntry{EntryId: e.EntryID, EntryDigest: e.EntryDigest, CertificateDer: e.Certificate})
	}
	return r.ask(ctx, rec, http.MethodPost, "/complete", in, &wire.CompleteRenewalResponse{})
}

// complete hands over all certificates. If the answer is lost, the status says whether
// they arrived; if they didn't, they stay here for the next time.
func (r *Renewal) complete(ctx context.Context, rec renewalRecord) (*wire.RenewalStatus, error) {
	s, err := r.deliver(ctx, rec)
	var no refusal
	if err == nil || errors.As(err, &no) && no.status/100 == 4 {
		return s, err
	}
	now, lost := r.status(ctx, rec)
	if lost != nil || now.GetState() == wire.RenewalPending {
		return nil, err
	}
	return now, nil
}

// install follows the issuer until it is done. resumed: the certificates were there
// before, so an install that stopped is started again. That needs no key.
func (r *Renewal) install(ctx context.Context, rec renewalRecord, s *wire.RenewalStatus, resumed bool) error {
	var err error
	if resumed && stopped(s) {
		if rec.signed() { // the same bytes, so the issuer confirms that it has these
			if s, err = r.deliver(ctx, rec); err != nil {
				return err
			}
		}
		if stopped(s) {
			in := &wire.RetryRenewalInstallRequest{OperationId: rec.OperationID, Generation: rec.Generation}
			if s, err = r.ask(ctx, rec, http.MethodPost, "/retry-install", in, &wire.RetryRenewalInstallResponse{}); err != nil {
				return err
			}
		}
	}
	for n := 0; ; n++ {
		unfinished, err := r.noteInstall(rec, s)
		if err != nil || unfinished == nil {
			return err
		}
		if n >= r.polls {
			return unfinished
		}
		select {
		case <-ctx.Done():
			return unfinished
		case <-time.After(r.every):
		}
		if s, err = r.status(ctx, rec); err != nil {
			return unfinished // known before, and the next time asks again
		}
	}
}

// noteInstall records how far the issuer is. Neither unfinished nor an error: it is done.
func (r *Renewal) noteInstall(rec renewalRecord, s *wire.RenewalStatus) (unfinished, err error) {
	var state Status
	switch s.GetState() {
	case wire.RenewalCompleted:
		for _, e := range s.GetEntries() {
			if !e.GetActivated() || e.GetStagedCertificateFingerprint() == "" {
				return nil, Rejected("the issuer doesn't show every certificate in use")
			}
		}
		r.mu.Lock()
		r.token = renewalToken{} // it has no more use
		r.mu.Unlock()
		return nil, r.save(renewalRecord{State: StatusCompleted, NotAfter: rec.ends()})
	case wire.RenewalClosed:
		why := "it was stopped"
		switch s.GetCloseReason() {
		case wire.RenewalClosedExpired:
			why = "it has expired"
		case wire.RenewalClosedSuperseded:
			why = "there is a newer renewal"
		}
		return nil, errors.Join(Stale(why), r.save(renewalRecord{State: Status(codeStale)}))
	case wire.RenewalStaged:
		state, unfinished = StatusInstalling, ErrInstalling
	case wire.RenewalPartialInstall:
		state, unfinished = StatusPartialInstall, ErrPartialInstall
		if uploaded(s) {
			state, unfinished = StatusInstalling, ErrUploaded
		}
	default:
		return nil, Service("the issuer's answer isn't known here")
	}
	if now := r.record(); now.State != state || now.Stopped != stopped(s) {
		rec.State, rec.Stopped = state, stopped(s)
		if err := r.save(rec); err != nil {
			return nil, err
		}
	}
	r.set(state, RequestID{})
	return unfinished, nil
}

// unattended marks a context in which nobody can be asked to sign in.
type unattended struct{}

const (
	followEvery = 15 * time.Second
	followLimit = 20 * time.Minute // the CAs take up to 10
)

// Installing: the issuer has every certificate, and the app hasn't heard that it is done
// or that it stopped.
func (r *Renewal) Installing() bool {
	rec := r.record()
	return rec.State == StatusInstalling && !rec.Stopped
}

// InstallStopped: the issuer has every certificate, but needs to be told to go on.
func (r *Renewal) InstallStopped() bool {
	rec := r.record()
	return rec.State == StatusPartialInstall || rec.State == StatusInstalling && rec.Stopped
}

// Following: see Follow.
func (r *Renewal) Following() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.follows
}

// NotAfter is when the certificates of the last completed renewal here end, in Unix
// seconds, or 0.
func (r *Renewal) NotAfter() int64 { return r.record().NotAfter }

// NeedsKey: the next step may be a signature. Once all are signed, none is.
func (r *Renewal) NeedsKey() bool {
	rec := r.record()
	return !rec.signed()
}

// Pins are what the renewal goes by.
func (r *Renewal) Pins() *RenewalIssuer { return &r.issuer }

// ExpectedKeys are the keys that can sign the entry that [Renewal.Next] returned: the one
// that the issuer asks for.
func (r *Renewal) ExpectedKeys() []RenewalKey {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, k := range r.issuer.Keys {
		if k.KeyID == r.signer {
			return []RenewalKey{k}
		}
	}
	return r.issuer.Keys
}

// Follow reads the status of an install that goes on after the person closed the window,
// until it has ended. It uses the sign-in that is there, and never asks for another one.
// It returns at once, without calling began, if it can't ask or is at it already.
func (r *Renewal) Follow(ctx context.Context, began func()) {
	r.mu.Lock()
	if r.follows || r.token.bearer == "" {
		r.mu.Unlock()
		return
	}
	r.follows = true
	r.mu.Unlock()
	began()
	defer func() {
		r.mu.Lock()
		r.follows = false
		r.mu.Unlock()
	}()
	ctx, cancel := context.WithTimeout(context.WithValue(ctx, unattended{}, true), followLimit)
	defer cancel()
	for r.Installing() {
		select {
		case <-ctx.Done():
			return
		case <-time.After(r.follow):
		}
		if !r.followOnce(ctx) {
			return
		}
	}
}

func (r *Renewal) followOnce(ctx context.Context) (goOn bool) {
	r.step.Lock()
	defer r.step.Unlock()
	if !r.Installing() {
		return false
	}
	rec := r.record()
	s, err := r.status(ctx, rec)
	if err != nil {
		e := settled(err)
		r.mu.Lock()
		expired := r.token.expires <= r.clock()+tokenMargin
		r.mu.Unlock()
		return e.Code == codeService && !expired // it may be there again the next time
	}
	unfinished, err := r.noteInstall(rec, s)
	if err == nil && unfinished == nil {
		r.set(StatusCompleted, RequestID{})
	} else if err != nil {
		r.set(Status(settled(err).Code), RequestID{})
	}
	return unfinished != nil
}

// stopped: the issuer doesn't go on by itself.
func stopped(s *wire.RenewalStatus) bool {
	if s.GetState() == wire.RenewalPartialInstall {
		return !uploaded(s)
	}
	if s.GetState() != wire.RenewalStaged {
		return false
	}
	for _, e := range s.GetEntries() {
		if e.GetInstallError() != 0 {
			return true
		}
	}
	return false
}

// uploaded: every certificate is uploaded, so all that is left is that the CAs use them.
// Until they do, the issuer reports that as the entry's install error.
func uploaded(s *wire.RenewalStatus) bool {
	for _, e := range s.GetEntries() {
		if !e.GetUploaded() {
			return false
		}
		switch e.GetInstallError() {
		case 0, wire.RenewalActivationNotObserved:
		default:
			return false
		}
	}
	return len(s.GetEntries()) > 0
}

// find is the entry that a ceremony is for.
func (r *Renewal) find(id RequestID) (renewalRecord, int, error) {
	rec := r.record()
	for n, e := range rec.Entries {
		if e.request() == id {
			return rec, n, nil
		}
	}
	return rec, 0, Stale("this renewal isn't open any more")
}

// renewalSource gives the entries to the [Ceremony], one at a time.
type renewalSource struct{ r *Renewal }

// Fetch reads the entry as the issuer has it now.
func (x renewalSource) Fetch(id RequestID) (*Binding, error) {
	r := x.r
	rec, n, err := r.find(id)
	if err != nil {
		return nil, err
	}
	s, err := r.status(r.ctx, rec)
	if err != nil {
		return nil, settled(err)
	}
	if s.GetState() != wire.RenewalPending {
		return nil, Stale("the issuer takes no more certificates for it")
	}
	o := s.GetOperation()
	request, _, err := r.issuer.request(o.GetEntries()[n])
	if err != nil {
		return nil, err
	}
	return &Binding{RequestID: id.id, Revision: uint64(o.GetGeneration()), IssuedAt: uint64(o.GetIssuedAt().GetSeconds()),
		ExpiresAt: uint64(o.GetExpiresAt().GetSeconds()), Identity: o.GetOperator().GetSubject(), Target: o.GetIssuer(),
		Operation: SignCertificate{Choices: []CertificateRequest{request}}}, nil
}

// Status settles a signature that was cut off. "Completed" is about the signature
// of this entry only: its certificate is on disk, or the issuer has it.
func (x renewalSource) Status(id RequestID) (RemoteOutcome, error) {
	r := x.r
	rec, n, err := r.find(id)
	if err != nil {
		return Pending, err
	}
	if len(rec.Entries[n].Certificate) > 0 {
		return Completed, nil
	}
	s, err := r.status(r.ctx, rec)
	if err != nil {
		return Pending, settled(err)
	}
	switch s.GetState() {
	case wire.RenewalStaged, wire.RenewalPartialInstall, wire.RenewalCompleted:
		return Completed, nil
	case wire.RenewalClosed:
		return Closed, nil
	}
	return Pending, nil
}

// Deliver puts the signed certificate on disk. The issuer gets it from [Renewal.Next],
// with the others.
func (x renewalSource) Deliver(id RequestID, revision uint64, outcome Outcome) error {
	r := x.r
	rec, n, err := r.find(id)
	if err != nil {
		return err
	}
	c, ok := outcome.(Certificate)
	if !ok || revision != uint64(rec.Generation) || len(rec.Entries[n].Certificate) > 0 {
		return Rejected("the certificate is for something else")
	}
	rec.Entries[n].Certificate = c.DER
	return r.save(rec)
}
