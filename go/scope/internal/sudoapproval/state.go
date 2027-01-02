// SPDX-License-Identifier: Apache-2.0

package sudoapproval

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"slices"
	"time"
)

const (
	// maxNotices: agents that couldn't be told, kept for the list. More drop the oldest.
	maxNotices = 50
	// maxSeen: requests of this machine that are remembered, so that their copies in
	// Flow aren't shown as well.
	maxSeen = 1000
)

var errUnreachable = errors.New("The approval service can't be reached.")

// Summary is what the main window and the tray may know.
type Summary struct {
	Open    int `json:"open"`
	Notices int `json:"notices"`
}

const (
	viewList   = "list"
	viewReview = "review"
	viewDevice = "device" // the key with which this computer signs
	viewJobs   = "jobs"   // the fixed jobs of other machines
)

// view is what the approval window shows. No kind: it is closed.
type view struct {
	kind string
	id   string // of a review
	// fromList: opened from the list, which comes back afterwards.
	fromList bool
}

func (v view) MarshalJSON() ([]byte, error) {
	switch v.kind {
	case "":
		return []byte("null"), nil
	case viewReview:
		return json.Marshal(struct {
			Kind     string `json:"kind"`
			ID       string `json:"id"`
			FromList bool   `json:"from_list"`
		}{v.kind, v.id, v.fromList})
	}
	return json.Marshal(struct {
		Kind string `json:"kind"`
	}{v.kind})
}

// effect is something to carry out after a change of the state.
type effect interface{}

type (
	// chime: the next toast is about something new, so it comes with a sound.
	chime       struct{}
	showRequest struct {
		frame *requestFrame
	}
	showRemote struct{ remote *remote }
	// answerRemote: sign the user's decision on it, and pass that to Flow.
	answerRemote struct {
		remote  *remote
		approve bool
	}
	showSummary  struct{ count int }
	closeRequest struct{ id string }
	closeSummary struct{}
	tell         struct{ title, body string }
	openWindow   struct{ focus bool }
	closeWindow  struct{}
	changed      struct{ summary Summary }
	finished     struct {
		frame *finishedFrame
	}
)

// Notice is an agent that could not be woken.
type notice struct {
	ID     string `json:"id"`
	Result string `json:"result"`
	Why    string `json:"why"`
}

// item is a request in the list.
type item struct {
	ID        string `json:"id"`
	Requester string `json:"requester"`
	Host      string `json:"host"`
	Command   string `json:"command"`
	IsScript  bool   `json:"is_script"`
	Warnings  int    `json:"warnings"`
	// Milliseconds since 1970.
	CreatedAt *int64 `json:"created_at"`
	ExpiresAt *int64 `json:"expires_at"`
	Answering bool   `json:"answering"`
	// Failed is why the user's last answer here didn't get through.
	Failed *string `json:"failed"`
	// Remote is set for a request of another machine.
	Remote *elsewhere `json:"remote"`
}

type elsewhere struct {
	// MachineID is from the signed request, like everything else that is shown.
	MachineID string `json:"machine_id"`
	// FlowRefusal is why an earlier answer didn't count. The only text that comes
	// from Flow and not from the request: always shown as such.
	FlowRefusal *string `json:"flow_refusal"`
}

// device is the public half of the key with which this computer signs for its admin.
type device struct {
	KeyID     string `json:"key_id"` // lowercase hex SHA-256 of the public key
	Algorithm string `json:"algorithm"`
	// PublicKey is SPKI in DER, Base64: what `workfort-sudo-approver device add` takes.
	PublicKey string `json:"public_key"`
}

// detail is all of a request, for Review.
type detail struct {
	item
	Cwd          string   `json:"cwd"`
	Executable   string   `json:"executable"`
	Argv         []string `json:"argv"`
	Script       *string  `json:"script"`
	Details      *string  `json:"details"`
	WarningTexts []string `json:"warning_texts"`
}

type snapshot struct {
	// Fort is what the user calls the fort that remote requests come through, or "".
	Fort      string `json:"fort,omitempty"`
	Connected bool   `json:"connected"`
	View      view   `json:"view"`
	Requests  []item `json:"requests"`
	// Runs are the requests that the user approved lately, or that still run.
	Runs    []runItem `json:"runs"`
	Notices []notice  `json:"notices"`
	// Broken: requests in Flow that can't be shown, so can't be answered here.
	Broken []broken `json:"broken"`
	Device *device  `json:"device"`
	// Jobs only while the window shows them: they can be long.
	Jobs *jobs `json:"jobs"`
}

type nextWake int

const (
	wakeSend nextWake = iota
	wakeConfirm
	wakeWait
)

// approvals knows the open requests, and what follows from each message of the
// service. No sockets, windows or toasts here.
type approvals struct {
	connected bool
	// settled: the requests that were waiting before this connection have all come.
	settled bool
	// open has the oldest first. Those of other machines have the ID remote.key.
	open []*requestFrame
	// remotes is what else there is to know about those, by that ID.
	remotes map[string]*remote
	broken  []broken
	// seen are this machine's own requests, the latest last.
	seen []string
	// heard are the requests that had their sound, the latest last. Kept without a
	// connection: the next one brings the same requests again.
	heard []string
	// runs are this machine's requests that the user approved. Kept without a connection:
	// the next one brings them up to date.
	runs   []*runFrame
	device *device
	jobs   jobs
	failed map[string]string
	// answering: answered here; the service hasn't confirmed it yet.
	answering map[string]bool
	summaryUp bool
	view      view
	notices   []notice
	// wakes: false while the wake for an ended request is sent; true once Flow took or
	// refused it, when only the confirmation may still be missing.
	wakes map[string]bool
}

func newApprovals() *approvals {
	return &approvals{remotes: map[string]*remote{}, failed: map[string]string{}, answering: map[string]bool{}, wakes: map[string]bool{}}
}

func millis(t *time.Time) *int64 {
	if t == nil {
		return nil
	}
	ms := t.UnixMilli()
	return &ms
}

func list[T any](v []T) []T {
	if v == nil {
		return []T{}
	}
	return v
}

func (a *approvals) summary() Summary { return Summary{Open: len(a.open), Notices: len(a.notices)} }

func (a *approvals) changed() effect { return changed{a.summary()} }

func (a *approvals) find(id string) *requestFrame {
	for _, r := range a.open {
		if r.ID == id {
			return r
		}
	}
	return nil
}

func (a *approvals) item(r *requestFrame) item {
	i := item{ID: r.ID, Requester: r.Requester, Host: r.Host, Command: oneLine(r.Argv), IsScript: r.Script != nil,
		Warnings: len(r.Warnings), CreatedAt: millis(r.CreatedAt), ExpiresAt: millis(r.ExpiresAt), Answering: a.answering[r.ID]}
	if why, ok := a.failed[r.ID]; ok {
		i.Failed = &why
	}
	if m := a.remotes[r.ID]; m != nil {
		i.Remote = &elsewhere{MachineID: m.request.MachineID, FlowRefusal: m.refusal}
	}
	return i
}

func (a *approvals) snapshot() snapshot {
	s := snapshot{Connected: a.connected, View: a.view, Requests: []item{}, Runs: a.runItems(), Notices: list(slices.Clone(a.notices)),
		Broken: list(slices.Clone(a.broken)), Device: a.device}
	for _, r := range a.open {
		s.Requests = append(s.Requests, a.item(r))
	}
	if a.view.kind == viewJobs {
		s.Jobs = a.jobs.clone()
	}
	return s
}

func (a *approvals) detail(id string) *detail {
	r := a.find(id)
	if r == nil {
		return nil
	}
	return &detail{item: a.item(r), Cwd: r.Cwd, Executable: r.Executable, Argv: list(r.Argv), Script: r.Script,
		Details: r.Details, WarningTexts: list(r.Warnings)}
}

// ---- The connection ----

func (a *approvals) connect() []effect {
	a.connected, a.settled = true, false
	return []effect{a.changed()}
}

// disconnect forgets the requests: some may be answered before the next connection,
// which brings those that are still open.
func (a *approvals) disconnect() []effect {
	a.connected, a.settled = false, false
	clear(a.answering)
	clear(a.failed)
	// Without the service nothing can be signed.
	a.device = nil
	a.jobs = jobs{}
	clear(a.remotes)
	a.broken = nil
	var out []effect
	for _, r := range a.open {
		out = append(out, closeRequest{r.ID})
	}
	a.open = nil
	if a.summaryUp {
		a.summaryUp = false
		out = append(out, closeSummary{})
	}
	return append(out, a.changed())
}

// settle: what was waiting before has come. One toast for all of it.
func (a *approvals) settle() []effect {
	if a.settled {
		return nil
	}
	a.settled = true
	out := a.chime()
	switch len(a.open) {
	case 0:
	case 1:
		out = append(out, a.toast(a.open[0]))
	default:
		a.summaryUp = true
		out = append(out, showSummary{len(a.open)})
	}
	// Answered while there was no connection.
	return append(out, a.leaveReview()...)
}

// chime is a sound, if there is a request that hasn't had one. One that is back
// because its answer didn't count gets another.
func (a *approvals) chime() []effect {
	fresh := false
	for _, r := range a.open {
		m := a.remotes[r.ID]
		mark := r.ID
		if m != nil && m.refusal != nil {
			mark += *m.refusal
		}
		if slices.Contains(a.heard, mark) {
			continue
		}
		fresh = true
		a.heard = append(a.heard, mark)
		if m != nil { // it may turn out to be one of this machine
			a.heard = append(a.heard, m.request.ID)
		}
	}
	a.heard = latest(a.heard)
	if !fresh {
		return nil
	}
	return []effect{chime{}}
}

func latest(ids []string) []string {
	return slices.Delete(ids, 0, max(0, len(ids)-maxSeen))
}

func (a *approvals) toast(r *requestFrame) effect {
	if m := a.remotes[r.ID]; m != nil {
		return showRemote{m}
	}
	return showRequest{r}
}

// ---- Messages of the service ----

func (a *approvals) request(r *requestFrame) []effect {
	if r.ID == "" || a.find(r.ID) != nil {
		return nil
	}
	a.seen = latest(append(a.seen, r.ID))
	// It can be answered right here, without Flow.
	var out []effect
	for key, m := range a.remotes {
		if m.request.ID == r.ID {
			out = append(out, a.resolved(key)...)
			break
		}
	}
	a.open = append(a.open, r)
	if a.settled {
		out = append(out, a.chime()...)
		out = append(out, showRequest{r})
	}
	return append(out, a.changed())
}

// resolved: the request isn't open any more, whatever the outcome.
func (a *approvals) resolved(id string) []effect {
	before := len(a.open)
	a.open = slices.DeleteFunc(a.open, func(r *requestFrame) bool { return r.ID == id })
	delete(a.answering, id)
	delete(a.failed, id)
	delete(a.remotes, id)
	if len(a.open) == before {
		return nil
	}
	out := []effect{closeRequest{id}}
	if a.summaryUp {
		if len(a.open) == 0 {
			a.summaryUp = false
			out = append(out, closeSummary{})
		} else {
			out = append(out, showSummary{len(a.open)})
		}
	}
	out = append(out, a.leaveReview()...)
	return append(out, a.changed())
}

// refused: the service refused a message of ours, such as a late answer.
func (a *approvals) refused(e *errorFrame) []effect {
	if !a.answering[e.ID] {
		return nil
	}
	delete(a.answering, e.ID)
	out := []effect{tell{"Your answer didn't count", e.Message}}
	if e.Code == "not_open" || e.Code == "not_found" {
		return append(out, a.resolved(e.ID)...)
	}
	return append(out, a.changed())
}

func (a *approvals) deviceKey(f *deviceKeyFrame) []effect {
	a.device = &device{KeyID: f.KeyID, Algorithm: f.Algorithm, PublicKey: base64.StdEncoding.EncodeToString(f.PublicKey)}
	return []effect{a.changed()}
}

// ---- Requests of other machines ----

// syncRemote takes what waits in Flow now, in place of what waited there before.
func (a *approvals) syncRemote(waiting []*remote, unread []broken) []effect {
	if a.device == nil {
		return nil
	}
	waiting = slices.DeleteFunc(slices.Clone(waiting), func(r *remote) bool { return slices.Contains(a.seen, r.request.ID) })
	var gone []string
	for key, old := range a.remotes {
		// One that came back after an answer that didn't count is new.
		if !slices.ContainsFunc(waiting, func(r *remote) bool { return r.sameVisit(old) }) {
			gone = append(gone, key)
		}
	}
	var out []effect
	for _, key := range gone {
		out = append(out, a.resolved(key)...)
	}
	var added []*remote
	for _, r := range waiting {
		key := r.key()
		if a.remotes[key] != nil {
			continue
		}
		a.open = append(a.open, r.frame())
		a.remotes[key] = r
		added = append(added, r)
	}
	if a.settled {
		out = append(out, a.chime()...)
		switch len(added) {
		case 0:
		case 1:
			out = append(out, showRemote{added[0]})
		default:
			a.summaryUp = true
			out = append(out, showSummary{len(a.open)})
		}
	}
	if len(added) > 0 || !slices.Equal(a.broken, unread) {
		a.broken = unread
		out = append(out, a.changed())
	}
	return out
}

// remoteFailed: the answer to a request of another machine didn't get through.
func (a *approvals) remoteFailed(key, why string) []effect {
	if !a.answering[key] {
		return nil
	}
	delete(a.answering, key)
	a.failed[key] = why
	var out []effect
	if a.view.kind != viewReview || a.view.id != key { // Review shows it itself
		out = append(out, tell{"Your answer didn't get through", why})
	}
	return append(out, a.changed())
}

// leaveReview leaves Review once its request is gone: back to the list it was opened
// from, or closes the window. One that the user approved stays: the window goes on with how
// it runs.
func (a *approvals) leaveReview() []effect {
	if a.view.kind != viewReview || a.find(a.view.id) != nil || a.findRun(a.view.id) != nil {
		return nil
	}
	if a.view.fromList && len(a.open) > 0 {
		a.view = view{kind: viewList}
		return []effect{a.changed()}
	}
	a.view = view{}
	return []effect{closeWindow{}}
}

// ---- The user ----

// answer checks an answer, and marks the request as answered: a second answer is
// refused until the service refused this one.
func (a *approvals) answer(id string, approve, onToast bool) error {
	if !a.connected {
		return errUnreachable
	}
	r := a.find(id)
	if r == nil {
		return errors.New("This request isn't open any more.")
	}
	if approve && onToast && !canApprove(r, a.remotes[id]) {
		return errors.New("This request needs a look in the Review window first.")
	}
	// The window's page can approve only what it has on display.
	if approve && !onToast && (a.view.kind != viewReview || a.view.id != id) {
		return errors.New("This request needs a look in the Review window first.")
	}
	if a.answering[id] {
		return errors.New("This request is being answered already.")
	}
	a.answering[id] = true
	delete(a.failed, id)
	return nil
}

// show opens the window with v. A window that opens by itself (!focus) doesn't change
// what an open one shows: somebody may be about to click there. Only a command that has
// ended makes room, or later requests would never open.
func (a *approvals) openView(v view, focus bool) []effect {
	if v.kind == viewReview && a.find(v.id) == nil {
		return nil
	}
	if run := a.findRun(a.view.id); !focus && a.view.kind != "" && (run == nil || run.State == runRunning) {
		return nil
	}
	a.view = v
	return []effect{openWindow{focus}, a.changed()}
}

// show: the user moved between the list, a request and the rest.
func (a *approvals) show(v view) []effect {
	if v.kind == viewReview && a.find(v.id) == nil && a.findRun(v.id) == nil {
		v = view{kind: viewList}
	}
	a.view = v
	return []effect{a.changed()}
}

// ---- Waking agents ----

// nextWake is what to do about a `finished`, which the service repeats.
func (a *approvals) nextWake(id string) nextWake {
	done, known := a.wakes[id]
	switch {
	case !known:
		a.wakes[id] = false
		return wakeSend
	case done:
		return wakeConfirm
	}
	return wakeWait
}

func (a *approvals) addNotice(n notice) []effect {
	a.notices = append(a.notices, n)
	if len(a.notices) > maxNotices {
		a.notices = slices.Delete(a.notices, 0, 1)
	}
	return []effect{tell{"An agent could not be told", "Its sudo request has ended, but it wasn't woken: " + n.Why +
		". The result stays on this computer."}, a.changed()}
}

func (a *approvals) dismissNotice(id string) []effect {
	a.notices = slices.DeleteFunc(a.notices, func(n notice) bool { return n.ID == id })
	return []effect{a.changed()}
}
