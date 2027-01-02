// SPDX-License-Identifier: Apache-2.0

package host

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

// The user's forts: which there are, what they are called, and which one the app shows.
// Everything of a fort is stored under its name, a key that never changes; the label is
// for people.

const (
	// firstFort is the name of the fort of someone who never added one.
	firstFort = "default"
	maxLabel  = 60
	maxKey    = 40
)

// fortCommands change the user's forts.
var fortCommands = []string{"switch_fort", "add_fort", "rename_fort", "remove_fort", "check_fort"}

// fortEntry is a fort as /api/forts lists it.
type fortEntry struct {
	domain.Fort
	// Direct: signed in by the app itself, so no scope-server pushes its changes.
	Direct bool `json:"direct,omitempty"`
	// Label is what to call it: never empty.
	Label    string `json:"label"`
	SignedIn bool   `json:"signed_in"`
	// OIDCIssuer is who signs the user in, when the app has a sign-in for it.
	OIDCIssuer string `json:"oidc_issuer,omitempty"`
}

// Main is the fort that the app shows.
func (h *Host) Main() string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.main
}

// forts lists every fort once, by label: the configured ones, those that the user added
// and those with a sign-in. It asks none of them, so one that is down holds nothing up.
func (h *Host) forts(ctx context.Context) (any, error) { return h.list(ctx) }

func (h *Host) list(ctx context.Context) ([]fortEntry, error) {
	configured, err := h.db.ListForts(ctx)
	if err != nil {
		return nil, err
	}
	added, err := h.db.AppForts(ctx)
	if err != nil {
		return nil, err
	}
	sessions, err := h.db.OIDCSessions(ctx)
	if err != nil {
		return nil, err
	}
	labels, issuers := map[string]string{}, map[string]string{}
	out := []fortEntry{}
	add := func(e fortEntry) {
		if slices.ContainsFunc(out, func(x fortEntry) bool { return x.Name == e.Name }) {
			return
		}
		e.Label = cmp.Or(labels[e.Name], defaultLabel(e.Name, e.PylonURL()))
		e.OIDCIssuer = issuers[e.Name]
		_, err := h.account.Session(ctx, e.Name, nil)
		e.SignedIn = err == nil
		out = append(out, e)
	}
	for _, f := range added {
		labels[f.Name] = f.Label
	}
	for i := range sessions {
		issuers[sessions[i].FortName] = sessions[i].IssuerURL
		if f, err := h.account.Fort(ctx, sessions[i].FortName); err == nil {
			f.Local = f.Local || f.Name == localFort
			add(fortEntry{Fort: f, Direct: true})
		}
	}
	for _, f := range configured {
		add(fortEntry{Fort: f})
	}
	for _, f := range added {
		if f.Pylon != "" { // else only its choice was stored: there is nothing to open
			add(fortEntry{Fort: appFort(f), Direct: true})
		}
	}
	slices.SortStableFunc(out, func(a, b fortEntry) int {
		return cmp.Or(strings.Compare(strings.ToLower(a.Label), strings.ToLower(b.Label)), strings.Compare(a.Name, b.Name))
	})
	return out, nil
}

func appFort(f domain.AppFort) domain.Fort {
	return domain.Fort{Name: f.Name, Pylon: &f.Pylon, Services: []domain.ServiceConfig{}}
}

// defaultLabel is for a fort without a name of the user's: its host, as two forts called
// "default" could not be told apart.
func defaultLabel(name, address string) string {
	if name == localFort {
		return "Local WorkFort"
	}
	if u, err := url.Parse(address); err == nil && u.Host != "" {
		return u.Host
	}
	return name
}

// Has tells whether a fort is on this device. An unreadable list is no "no".
func (h *Host) Has(ctx context.Context, fort string) bool {
	all, err := h.list(ctx)
	return err != nil || slices.ContainsFunc(all, func(e fortEntry) bool { return e.Name == fort })
}

// Label is what the user calls a fort.
func (h *Host) Label(ctx context.Context, fort string) string {
	all, err := h.list(ctx)
	if i := slices.IndexFunc(all, func(e fortEntry) bool { return e.Name == fort }); err == nil && i >= 0 {
		return all[i].Label
	}
	return defaultLabel(fort, "")
}

// Address is where a fort's Pylon is, without a trailing slash, or "".
func (h *Host) Address(ctx context.Context, fort string) string {
	f, err := h.fort(ctx, fort)
	if err != nil {
		return ""
	}
	return f.PylonURL()
}

// Labels are what the user calls the forts with a session, and how many forts there are.
func (h *Host) Labels(ctx context.Context) (signedIn []string, forts int) {
	all, _ := h.list(ctx)
	for _, e := range all {
		if e.SignedIn {
			signedIn = append(signedIn, e.Label)
		}
	}
	return signedIn, len(all)
}

// Show makes a fort the main one: its services, streams and native parts take over from
// those of the earlier one. It asks the fort nothing, so it works for one that is down.
func (h *Host) Show(ctx context.Context, fort string) error {
	h.switching.Lock()
	defer h.switching.Unlock()
	if fort == h.Main() {
		return nil
	}
	if err := h.db.ActivateAppFort(ctx, fort); err != nil {
		return err
	}
	h.mu.Lock()
	h.main = fort
	h.mu.Unlock()
	h.server.Switch(fort)
	h.fortsChanged()
	return nil
}

func (h *Host) fortsChanged() {
	if h.FortsChanged != nil {
		h.FortsChanged()
	}
}

func (h *Host) switchFort(ctx context.Context, fort string) error {
	all, err := h.list(ctx)
	if err != nil {
		return err
	}
	// The first fort is there before anyone signed in to it.
	if fort != firstFort && !slices.ContainsFunc(all, func(e fortEntry) bool { return e.Name == fort }) {
		return errNoFort
	}
	return h.Show(ctx, fort)
}

var errNoFort = errors.New("this fort isn't on this device any more")

func cleanLabel(label string) (string, error) {
	label = strings.Join(strings.Fields(label), " ")
	if utf8.RuneCountInString(label) > maxLabel {
		return "", fmt.Errorf("the name can have %d characters at most", maxLabel)
	}
	if strings.ContainsFunc(label, func(r rune) bool { return !unicode.IsPrint(r) }) {
		return "", errors.New("the name has characters that can't be shown")
	}
	return label, nil
}

// cleanAddress takes a host name or a URL, as the sign-in does.
func cleanAddress(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if !strings.Contains(raw, "://") {
		raw = "https://" + raw
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "http" && u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", errors.New("enter the address of the fort, for example fort.example.com")
	}
	u.Host, u.Path, u.RawPath = strings.ToLower(u.Host), strings.TrimRight(u.Path, "/"), strings.TrimRight(u.RawPath, "/")
	return u.String(), nil
}

// fortKey makes a name for the store and for addresses out of a label.
func fortKey(label string, taken func(string) bool) string {
	key := strings.Trim(strings.Map(func(r rune) rune {
		if r = unicode.ToLower(r); r >= 'a' && r <= 'z' || r >= '0' && r <= '9' {
			return r
		}
		return '-'
	}, label), "-")
	for strings.Contains(key, "--") {
		key = strings.ReplaceAll(key, "--", "-")
	}
	key = strings.Trim(key[:min(len(key), maxKey)], "-")
	if key == "" {
		key = "fort"
	}
	for n, base := 2, key; taken(key); n++ {
		key = fmt.Sprintf("%s-%d", base, n)
	}
	return key
}

func withoutScheme(address string) string {
	_, rest, _ := strings.Cut(address, "://")
	return strings.TrimRight(rest, "/")
}

// addFort stores a fort to sign in to. It is not asked: that is the sign-in's job.
func (h *Host) addFort(ctx context.Context, label, address string) (string, error) {
	label, err := cleanLabel(label)
	if err != nil {
		return "", err
	}
	if address, err = cleanAddress(address); err != nil {
		return "", err
	}
	h.editing.Lock()
	defer h.editing.Unlock()
	all, err := h.list(ctx)
	if err != nil {
		return "", err
	}
	for _, e := range all {
		if withoutScheme(e.PylonURL()) == withoutScheme(address) {
			return "", fmt.Errorf("this fort is here already: %s", e.Label)
		}
		if label != "" && strings.EqualFold(e.Label, label) {
			return "", fmt.Errorf("another fort is called %s already", e.Label)
		}
	}
	key := fortKey(cmp.Or(label, defaultLabel("", address)), func(k string) bool {
		return k == firstFort || k == localFort || slices.ContainsFunc(all, func(e fortEntry) bool { return e.Name == k })
	})
	// Nothing of an earlier fort with this name may show up in the new one.
	if err := h.db.ForgetAppFort(ctx, key); err != nil {
		return "", err
	}
	if err := h.db.SaveAppFort(ctx, domain.AppFort{Name: key, Label: label, Pylon: address}); err != nil {
		return "", err
	}
	h.fortsChanged()
	return key, nil
}

func (h *Host) renameFort(ctx context.Context, fort, label string) error {
	label, err := cleanLabel(label)
	if err != nil {
		return err
	}
	h.editing.Lock()
	defer h.editing.Unlock()
	all, err := h.list(ctx)
	if err != nil {
		return err
	}
	i := slices.IndexFunc(all, func(e fortEntry) bool { return e.Name == fort })
	if i < 0 {
		return errNoFort
	}
	for _, e := range all {
		if e.Name != fort && label != "" && strings.EqualFold(e.Label, label) {
			return fmt.Errorf("another fort is called %s already", e.Label)
		}
	}
	f := domain.AppFort{Name: fort, Label: label}
	added, err := h.db.AppForts(ctx)
	if err != nil {
		return err
	}
	for _, x := range added {
		if x.Name == fort {
			f.Pylon = x.Pylon
		}
	}
	if err := h.db.SaveAppFort(ctx, f); err != nil {
		return err
	}
	h.fortsChanged()
	return nil
}

// removeFort signs out of a fort and deletes what this device has of it. It returns the
// fort that the app shows then. If more than discard items wait in the fort's outbox, it
// stays and waiting says how many.
func (h *Host) removeFort(ctx context.Context, fort string, discard int) (shown string, waiting int, err error) {
	if fort == localFort {
		return "", 0, errors.New("remove Local WorkFort in its own settings")
	}
	ended, waiting, err := h.forgetFort(ctx, fort, discard)
	if err != nil || waiting > 0 {
		return "", waiting, err
	}
	// Without the lock: a fort that doesn't answer must not hold up changes of others.
	ended()
	return h.Main(), 0, nil
}

// forgetFort is removeFort on this device. ended waits until the fort was asked to end
// the session.
func (h *Host) forgetFort(ctx context.Context, fort string, discard int) (ended func(), waiting int, err error) {
	ended = func() {}
	h.editing.Lock()
	defer h.editing.Unlock()
	all, err := h.list(ctx)
	if err != nil {
		return ended, 0, err
	}
	i := slices.IndexFunc(all, func(e fortEntry) bool { return e.Name == fort })
	if i < 0 {
		return ended, 0, nil // twice
	}
	// Before the app shows another one. Remove checks again.
	if waiting, err = h.db.OutboxWaiting(ctx, fort); err != nil || waiting > discard {
		return ended, waiting, err
	}
	if fort == h.Main() {
		// First, so that nothing goes on writing for the one that goes.
		next := firstFort
		if all = slices.Delete(all, i, i+1); len(all) > 0 {
			next = all[0].Name
		}
		if next != fort {
			if err := h.Show(ctx, next); err != nil {
				return ended, 0, err
			}
		}
	}
	if ended, waiting, err = h.account.Remove(ctx, fort, discard); err != nil || waiting > 0 {
		return ended, waiting, err
	}
	if err := h.db.ForgetAppFort(ctx, fort); err != nil {
		return ended, 0, err
	}
	if err := h.db.DeleteFort(ctx, fort); err != nil && !errors.Is(err, domain.ErrNotFound) {
		return ended, 0, err
	}
	if fort == h.Main() { // the last one: its badge counts go too
		h.server.Renew()
	}
	h.fortsChanged()
	return ended, 0, nil
}

// FortPort reaches the services of one fort for as long as it is used, whichever the app
// shows: an answer to a request goes to the fort that it came from.
type FortPort struct {
	h    *Host
	Fort string
}

func (h *Host) Port(fort string) FortPort { return FortPort{h, fort} }

func (p FortPort) Call(ctx context.Context, service, method, path string, body []byte) (status int, answer []byte, err error) {
	return p.h.server.CallFort(ctx, p.Fort, service, method, path, body)
}

func (p FortPort) Dial(ctx context.Context, service, path string) (*websocket.Conn, error) {
	return p.h.server.DialFort(ctx, p.Fort, service, path)
}
