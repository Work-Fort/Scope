// SPDX-License-Identifier: Apache-2.0

package hardwarekey

import (
	"bytes"
	"cmp"
	"fmt"
	"maps"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
)

// One request from start to end: fetch, check, show, ask the key, deliver.
//
//   - What is shown comes from the checked request, and consent is bound to the digest of
//     exactly that. It is fetched again before the key is asked. Each request needs a
//     consent and a PIN of its own, also while a key with a cached touch would answer
//     without being touched.
//   - The journal is written before the key is asked. If the result is then lost, the
//     request is never repeated: only its authenticated status counts.
//   - Nothing is retried, and no capability falls back to another one.

const maxStatuses = 256

// Clock returns Unix seconds.
type Clock func() uint64

// SystemClock: a clock before 1970 makes every request too new to accept.
func SystemClock() uint64 { return uint64(max(time.Now().Unix(), 0)) }

// Pinned is what the app trusts on its own, whatever a request says. Don't change it
// after [New].
type Pinned struct {
	Profiles       []Profile
	UnlockProfiles []UnlockProfile
	Recipients     []string
	Formats        []DocumentFormat
}

// Status is all that web content may learn about a request: "none" (this app knows
// nothing about it), "open" (shown to the person), "working" (the key is being asked),
// "completed", or the [Error] Code of what went wrong.
type Status string

const (
	StatusNone      Status = "none"
	StatusOpen      Status = "open"
	StatusWorking   Status = "working"
	StatusCompleted Status = "completed"
)

// Line is one row of a review: plain text.
type Line struct {
	Name, Value string
	// Code: the value is for comparing letter by letter, in a monospaced font.
	Code bool
	// Apart: more space above it, because something else begins here.
	Apart bool
}

// Review is what the native screen shows: all of it, as plain text.
type Review struct {
	Title string
	// Agree is the label of the button that agrees, if it isn't the title.
	Agree string
	// Short: the lines after the first few are details. They scroll in a low window.
	Short bool
	// Intro is a sentence above the lines, if there is one. It doesn't scroll with them.
	Intro string
	Lines []Line
	// Keys are the labels of the enrolled keys, and Key which of them this review is for.
	// Without any, it is only a question.
	Keys []string
	Key  int
	// PIN is which of the key's PINs is needed. Empty without keys.
	PIN       PINKind
	ExpiresAt uint64
}

// Prepared is a checked request, for one of its keys. It can be executed or dismissed
// once.
type Prepared struct {
	id          RequestID
	binding     *Binding
	digest      [32]byte
	key         int
	certificate *checkedCertificate
	review      Review
	used        atomic.Bool
}

// Button is the label of the button that agrees.
func (r Review) Button() string { return cmp.Or(r.Agree, r.Title) }

func (p *Prepared) Review() Review {
	r := p.review
	r.Lines, r.Keys = slices.Clone(r.Lines), slices.Clone(r.Keys)
	return r
}

// Consent is only for the native screen, once the person has agreed to the review.
func (p *Prepared) Consent() *Consent { return &Consent{digest: p.digest, key: p.key} }

// UsesFIDO says whether the key is used through FIDO2 rather than PIV.
func (p *Prepared) UsesFIDO() bool {
	_, ok := p.binding.Operation.(Approve)
	return ok
}

// Consent: the person agreed to exactly one review. It counts once.
type Consent struct {
	digest [32]byte
	key    int
	used   atomic.Bool
}

type Ceremony struct {
	source  BindingSource
	journal Journal
	clock   Clock
	pinned  Pinned

	mu       sync.Mutex
	statuses map[RequestID]Status
}

func New(source BindingSource, journal Journal, clock Clock, pinned Pinned) *Ceremony {
	return &Ceremony{source: source, journal: journal, clock: clock, pinned: pinned, statuses: map[RequestID]Status{}}
}

// Status is for web content. It never fetches or starts anything.
func (c *Ceremony) Status(id RequestID) Status {
	c.mu.Lock()
	status, ok := c.statuses[id]
	c.mu.Unlock()
	if ok {
		return status
	}
	switch entry, err := c.journal.Read(id); {
	case err != nil:
		return Status(known(err, ErrStorage).Code)
	case entry == Done:
		return StatusCompleted
	case entry == Dispatched:
		return Status(ErrOutcomeUnknown.Code)
	}
	return StatusNone
}

func (c *Ceremony) set(id RequestID, status Status) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.statuses) >= maxStatuses {
		maps.DeleteFunc(c.statuses, func(_ RequestID, s Status) bool { return s != StatusWorking })
	}
	c.statuses[id] = status
}

// Prepare fetches the request and checks all that can be checked without the key. key is
// the person's choice among the enrolled keys.
func (c *Ceremony) Prepare(id RequestID, key int) (*Prepared, error) {
	p, err := c.prepare(id, key)
	if err != nil {
		e := known(err, Service("it failed"))
		if e == ErrAlreadyDone {
			c.set(id, StatusCompleted)
		} else {
			c.set(id, Status(e.Code))
		}
		return nil, e
	}
	c.set(id, StatusOpen)
	return p, nil
}

func (c *Ceremony) fetch(id RequestID) (*Binding, [32]byte, error) {
	given, err := c.source.Fetch(id)
	if err != nil {
		return nil, [32]byte{}, known(err, Service("it failed"))
	}
	if given == nil || given.Operation == nil {
		return nil, [32]byte{}, Rejected("unreadable request")
	}
	// A copy, so that nobody changes it after it was shown.
	b := *given
	b.Operation = given.Operation.clone()
	digest, err := b.Digest()
	return &b, digest, err
}

func (c *Ceremony) prepare(id RequestID, key int) (*Prepared, error) {
	if err := c.settle(id); err != nil {
		return nil, err
	}
	b, digest, err := c.fetch(id)
	if err != nil {
		return nil, err
	}
	now := c.clock()
	if err := b.check(id, now); err != nil {
		return nil, err
	}
	keys := b.Operation.keyLabels()
	if key < 0 || key >= len(keys) {
		return nil, Rejected("it names no such key")
	}

	p := &Prepared{id: id, binding: b, digest: digest, key: key}
	var title string
	var details []Line
	switch o := b.Operation.(type) {
	case Approve:
		if strings.TrimSpace(o.Approval.Action) == "" || len(o.Keys[key].CredentialID) == 0 {
			return nil, Rejected("it doesn't say what to approve")
		}
		title, details = "Approve", []Line{{Name: "Action", Value: o.Approval.Action}}
	case SignCertificate:
		request := o.Choices[key]
		if err := checkPIVKey(request.Key, eccP384); err != nil {
			return nil, err
		}
		at := slices.IndexFunc(c.pinned.Profiles, func(p Profile) bool { return p.Name == request.Profile })
		if at < 0 {
			return nil, Rejected("no pinned profile fits this certificate")
		}
		if p.certificate, err = checkCertificate(request, &c.pinned.Profiles[at], now); err != nil {
			return nil, err
		}
		title, details = "Sign a CA certificate", p.certificate.lines
	case Unlock:
		if err := checkUnlock(o.Unlock, o.Keys, c.pinned.Recipients); err != nil {
			return nil, err
		}
		if _, err := c.format(o.Unlock.Format); err != nil {
			return nil, err
		}
		if err := checkPIVKey(o.Keys[key], eccP256); err != nil {
			return nil, err
		}
		if _, err := findStanza(o.Unlock.WrappedIdentity, o.Keys[key]); err != nil {
			return nil, err
		}
		title, details = "Unlock a secret", o.Unlock.lines()
		if touchRule(c.pinned.UnlockProfiles, o.Keys[key]) == TouchAlwaysOrCached {
			details = append(details, Line{Name: "Touch", Value: "The key may answer without a touch"})
		}
	default:
		return nil, Rejected("unreadable request")
	}
	p.review = Review{Title: title, Lines: []Line{{Name: "For", Value: visible(b.Target)}, {Name: "Requested by", Value: visible(b.Identity)}}, Key: key, ExpiresAt: b.ExpiresAt}
	p.review.PIN = PIVPIN
	if p.UsesFIDO() {
		p.review.PIN = FIDO2PIN
	}
	for _, l := range details {
		p.review.Lines = append(p.review.Lines, Line{Name: l.Name, Value: visible(l.Value)})
	}
	for _, label := range keys {
		p.review.Keys = append(p.review.Keys, visible(label))
	}
	return p, nil
}

func (c *Ceremony) format(name string) (DocumentFormat, error) {
	for _, f := range c.pinned.Formats {
		if f.Name() == name {
			return f, nil
		}
	}
	return nil, Unsupported("the document's format")
}

// settle settles what an earlier attempt left open, by the service's word only.
func (c *Ceremony) settle(id RequestID) error {
	entry, err := c.journal.Read(id)
	if err != nil {
		return known(err, ErrStorage)
	}
	switch entry {
	case NoEntry:
		return nil
	case Done:
		return ErrAlreadyDone
	}
	remote, err := c.source.Status(id)
	if err != nil {
		return known(err, Service("it failed"))
	}
	switch remote {
	case Completed:
		if err := c.journal.Done(id); err != nil {
			return known(err, ErrStorage)
		}
		return ErrAlreadyDone
	case Closed:
		return Stale("it was closed without a result")
	}
	return ErrOutcomeUnknown
}

// Dismiss: the person closed the screen without agreeing.
func (c *Ceremony) Dismiss(p *Prepared) {
	if !p.used.Swap(true) {
		c.set(p.id, Status(ErrCancelled.Code))
	}
}

// Execute asks the key, once, and hands over the result. It uses up prepared, consent
// and pin. The PIN is empty only for [Key].System.
func (c *Ceremony) Execute(p *Prepared, consent *Consent, key Key, pin *PIN, cancel *Cancel) error {
	defer pin.Wipe()
	if p.used.Swap(true) {
		return Stale("it was already answered")
	}
	c.set(p.id, StatusWorking)
	// Holds if a transport or format panics.
	status := Status(ErrOutcomeUnknown.Code)
	defer func() { c.set(p.id, status) }()
	if err := c.execute(p, consent, key, pin, cancel); err != nil {
		e := known(err, ErrOutcomeUnknown)
		status = Status(e.Code)
		return e
	}
	status = StatusCompleted
	return nil
}

func (c *Ceremony) execute(p *Prepared, consent *Consent, key Key, pin *PIN, cancel *Cancel) error {
	id := p.id
	if consent == nil || consent.used.Swap(true) || consent.digest != p.digest || consent.key != p.key {
		return Stale("the approval was for something else")
	}
	if pin.empty() && key.System == nil {
		return Rejected("no PIN was typed")
	}
	if err := cancel.Check(); err != nil {
		return err
	}
	if err := c.settle(id); err != nil {
		return err
	}
	_, digest, err := c.fetch(id)
	if err != nil {
		return err
	}
	if digest != p.digest {
		return Stale("it changed after it was shown")
	}
	if err := p.binding.check(id, c.clock()); err != nil {
		return err
	}

	dispatched := false
	outcome, err := c.askKey(p, key, pin, cancel, func() error {
		if err := cancel.Check(); err != nil {
			return err
		}
		if err := p.binding.check(id, c.clock()); err != nil {
			return err
		}
		if err := c.journal.Dispatch(id); err != nil {
			return known(err, ErrStorage)
		}
		dispatched = true
		return nil
	})
	if err != nil {
		if !dispatched {
			return known(err, errUnreadable)
		}
		// The answer got lost: the key may have acted. So may it for an error that isn't ours.
		e := known(err, ErrOutcomeUnknown)
		if e == ErrOutcomeUnknown || e == ErrRemoved || e == errUnreadable || e.Code == codeService || e == ErrStorage {
			return ErrOutcomeUnknown
		}
		if err := c.journal.Clear(id); err != nil {
			return known(err, ErrStorage)
		}
		return e
	}
	if cancel.Cancelled() { // thrown away unused
		if err := c.journal.Clear(id); err != nil {
			return known(err, ErrStorage)
		}
		return ErrCancelled
	}
	// If this fails, the service may have the result all the same.
	if err := c.source.Deliver(id, p.binding.Revision, outcome); err != nil {
		return ErrOutcomeUnknown
	}
	if err := c.journal.Done(id); err != nil {
		return known(err, ErrStorage)
	}
	return nil
}

func (c *Ceremony) askKey(p *Prepared, key Key, pin *PIN, cancel *Cancel, dispatch func() error) (Outcome, error) {
	switch o := p.binding.Operation.(type) {
	case Approve:
		enrolled := o.Keys[p.key]
		hash := ClientDataHash(p.digest, o.Approval)
		var a Assertion
		var err error
		switch {
		case key.FIDO != nil:
			a, err = assertByKey(key.FIDO, enrolled, hash, pin, cancel, dispatch)
		case key.System != nil:
			a, err = assertBySystem(key.System, enrolled, p.digest, o.Approval, cancel, dispatch)
		default:
			err = errInterface
		}
		if err != nil {
			return nil, err
		}
		return Approved{bytes.Clone(enrolled.CredentialID), hash, a.AuthenticatorData, a.Signature}, nil
	case SignCertificate:
		if key.PIV == nil || p.certificate == nil {
			return nil, errInterface
		}
		card, err := unlockCard(key.PIV, o.Choices[p.key].Key, eccP384, TouchAlways, pin, cancel)
		if err != nil {
			return nil, err
		}
		if err := dispatch(); err != nil {
			return nil, err
		}
		signature, err := card.signP384(p.certificate.digest())
		if err != nil {
			return nil, err
		}
		der, err := p.certificate.finish(signature)
		if err != nil {
			return nil, err
		}
		return Certificate{der}, nil
	case Unlock:
		if key.PIV == nil {
			return nil, errInterface
		}
		format, err := c.format(o.Unlock.Format)
		if err != nil {
			return nil, err
		}
		enrolled := o.Keys[p.key]
		card, err := unlockCard(key.PIV, enrolled, eccP256, touchRule(c.pinned.UnlockProfiles, enrolled), pin, cancel)
		if err != nil {
			return nil, err
		}
		sealed, err := runUnlock(o.Unlock, format, card, enrolled, dispatch)
		if err != nil {
			return nil, err
		}
		return Sealed{o.Unlock.Recipient, sealed}, nil
	}
	return nil, errInterface
}

var errInterface = Unsupported("this operation over the key's interface")

// visible writes out characters that don't show or that reorder the text, so that the
// review can't look like something else.
func visible(text string) string {
	var out strings.Builder
	for _, r := range text {
		hidden := unicode.IsControl(r) || unicode.In(r, unicode.Cf, unicode.Zl, unicode.Zp) ||
			r >= 0x2060 && r <= 0x206f || r >= 0xe0000 && r <= 0xe007f
		if hidden {
			fmt.Fprintf(&out, "⟨U+%04X⟩", r)
		} else {
			out.WriteRune(r)
		}
	}
	return out.String()
}
