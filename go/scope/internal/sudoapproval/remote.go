// SPDX-License-Identifier: Apache-2.0

package sudoapproval

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

// Requests of other machines wait at a gate in Flow, which only carries them. What the
// user sees is read from the request's own bytes, after checking that their SHA-256 is
// the one that the gate is for, and exactly those bytes go to the root service of this
// computer to be signed for. The machine that asked checks the signature. Nothing else
// that Flow says about an item is shown, except why an earlier answer didn't count, and
// that is marked as Flow's.

const (
	subjectKind  = "workfort-remote-approval"
	refusalField = "last_answer_refused"
	// signedVersion is that of the request and the statement. A newer request may have
	// something in it that the user must see.
	signedVersion  = 1
	purposeApprove = "workfort-remote-approval"
	// maxRequest: in Base64 it still fits a line to the root service.
	maxRequest = (maxLine - 1024) / 4 * 3
	maxRefusal = 300 // characters of Flow's reason that are shown

	syncInterval  = 60 * time.Second // without a hint from the notifications
	syncRetry     = 10 * time.Second // after a look that failed or was incomplete
	showsTimeout  = 5 * time.Second
	dialTimeout   = 20 * time.Second
	flowSilence   = 150 * time.Second // Flow pings every minute
	maxReconnect  = 60 * time.Second
	maxFlowNotice = 4 << 20
)

// remote is a request of another machine, as checked and shown. It never changes.
type remote struct {
	item string // the work item
	// digest is what the gate asks to approve; Flow refuses an answer with another one.
	digest string
	// updatedAt is when the item last changed: it may have been at the gate before.
	updatedAt *time.Time
	// bytes are exactly what was hashed, is shown and gets signed.
	bytes   []byte
	sha256  string
	request *remoteRequest
	// refusal is why the last answer didn't count, as Flow tells it.
	refusal *string
}

// broken is a request that isn't shown, because it can't be read or isn't the one that
// the gate is for.
type broken struct {
	ID  string `json:"id"` // the work item
	Why string `json:"why"`
}

// key is its ID in the list. It names the exact bytes: should the item get another
// request while the user looks at this one, a click on Approve is not for that. And no
// request can pass as one of this machine or of another item.
func (r *remote) key() string { return "flow:" + r.item + ":" + r.sha256 }

// sameVisit: whether nothing has happened to the item since old.
func (r *remote) sameVisit(old *remote) bool {
	return r.item == old.item && r.digest == old.digest && r.sha256 == old.sha256 && sameTime(r.updatedAt, old.updatedAt)
}

// frame is it as a request of this machine, to be shown in the same way.
func (r *remote) frame() *requestFrame {
	q := r.request
	return &requestFrame{Type: "request", ID: r.key(), Host: q.Host, Requester: q.Requester, Cwd: q.Cwd,
		Executable: q.Executable, Argv: q.Argv, Script: q.Script, Warnings: q.Warnings, InlineApprove: q.InlineApprove,
		ExpiresAt: q.ExpiresAt, CreatedAt: q.CreatedAt, Details: q.Details}
}

func hash(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

// readRequest reads a request, if these are the bytes that the gate is for.
func readRequest(b []byte, expected string) (*remoteRequest, error) {
	if hash(b) != expected {
		return nil, errors.New("the attached request isn't the one to be approved")
	}
	r := new(remoteRequest)
	if decode(b, r) != nil {
		return nil, errors.New("the request can't be read")
	}
	if r.Version != signedVersion {
		return nil, errors.New("it needs a newer version of WorkFort")
	}
	if r.ID == "" || r.MachineID == "" {
		return nil, errors.New("the request doesn't say which machine it is for")
	}
	return r, nil
}

// loadRequest gets one request. why: it can't be shown, and trying again won't help.
func loadRequest(ctx context.Context, p Port, row *itemRow) (r *remote, why string, err error) {
	subject := row.Subject
	sum := subject.Ref
	if raw, err := hex.DecodeString(sum); err != nil || len(raw) != sha256.Size || strings.ToLower(sum) != sum ||
		subject.Kind != subjectKind || !plain(row.ID) {
		return nil, "its gate doesn't name a request", nil
	}
	body, err := call(ctx, p, http.MethodGet, "/v1/items/"+row.ID+"/attachments", nil)
	if err != nil {
		return nil, "", err
	}
	files, err := attachments(body)
	if err != nil {
		return nil, "", err
	}
	// The name only says which one to try; the hash decides.
	at := slices.IndexFunc(files, func(f *attachment) bool { return f.Filename == sum+".json" })
	if at < 0 {
		return nil, "the request isn't attached", nil
	}
	if size, err := files[at].SizeBytes.Int64(); files[at].SizeBytes != "" && (err != nil || size < 0 || size > maxRequest) {
		return nil, "the request is too large", nil
	}
	address := files[at].URL
	if path, _, ok := strings.Cut(address, "?"); !ok || !strings.HasPrefix(path, "/media/") {
		return nil, "", errors.New("Workflows gave no address for the request")
	}
	raw, err := call(ctx, p, http.MethodGet, address, nil)
	if err != nil {
		return nil, "", err
	}
	if len(raw) > maxRequest {
		return nil, "the request is too large", nil
	}
	request, err := readRequest(raw, sum)
	if err != nil {
		return nil, err.Error(), nil
	}
	if body, err = call(ctx, p, http.MethodGet, "/v1/items/"+row.ID, nil); err != nil {
		return nil, "", err
	}
	var item workItem
	if err := decodeFlow(body, &item); err != nil {
		return nil, "", err
	}
	return &remote{item: row.ID, digest: subject.Digest, updatedAt: row.UpdatedAt, sha256: sum, bytes: raw,
		request: request, refusal: refusal(&item)}, "", nil
}

// attachments come as a bare array, or in its wrapper.
func attachments(body []byte) ([]*attachment, error) {
	var all []json.RawMessage
	if json.Unmarshal(body, &all) != nil {
		var wrapper struct {
			Attachments json.RawMessage `json:"attachments"`
		}
		if err := json.Unmarshal(body, &wrapper); err != nil {
			return nil, fmt.Errorf("unreadable answer of Workflows: %w", err)
		}
		if json.Unmarshal(wrapper.Attachments, &all) != nil {
			return nil, nil
		}
	}
	files := make([]*attachment, len(all))
	for i, raw := range all {
		files[i] = new(attachment)
		if err := decodeFlow(raw, files[i]); err != nil {
			return nil, err
		}
	}
	return files, nil
}

func refusal(item *workItem) *string {
	s, _ := item.text(refusalField)
	if s == "" {
		return nil
	}
	why := []rune(s)
	text := string(why[:min(len(why), maxRefusal)])
	return &text
}

// ---- Following the gate ----

// sync reads what waits in Flow and shows it. Returns whether all of it was read.
// h.flow has what the last look found, hidden copies of local ones included.
func (h *hub) sync(ctx context.Context, p Port) bool {
	if !h.flow.acquire(ctx) {
		return false
	}
	defer h.flow.release()
	rows, err := search(ctx, p, "action_kind=approval&subject_kind="+subjectKind+"&include=subject")
	if err != nil {
		slog.Info("sudo approvals: no requests from Flow", "err", err)
		return false
	}
	var found []*remote
	var unread []broken
	complete := true
	for _, row := range slices.Backward(rows) { // oldest first, as in the list
		same := slices.IndexFunc(h.flow.value, func(r *remote) bool {
			return r.item == row.ID && r.digest == row.Subject.Digest && sameTime(r.updatedAt, row.UpdatedAt)
		})
		if same >= 0 {
			found = append(found, h.flow.value[same])
			continue
		}
		r, why, err := loadRequest(ctx, p, row)
		switch {
		case isStatus(err, http.StatusNotFound): // gone since it was listed
		case err != nil:
			slog.Info("sudo approvals: a request can't be read yet", "item", row.ID, "err", err)
			complete = false
		case why != "":
			slog.Warn("sudo approvals: a request can't be shown", "item", row.ID, "why", why)
			unread = append(unread, broken{row.ID, why})
		default:
			found = append(found, r)
		}
	}
	if ctx.Err() != nil { // given up halfway: what it found isn't all there is
		return false
	}
	h.change(func(a *approvals) []effect { return a.syncRemote(found, unread) })
	h.flow.value = found
	return complete
}

// follow keeps the requests in step with Flow, while this computer can sign.
func (h *hub) follow(ctx context.Context, p Port) {
	for ctx.Err() == nil {
		wait := syncInterval
		if h.canSign() && !h.sync(ctx, p) {
			wait = syncRetry
		}
		pause(ctx, wait, h.flowChanged)
	}
}

// pause waits for d, for early (nil is fine) or for the end of ctx.
func pause(ctx context.Context, d time.Duration, early <-chan struct{}) {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-early:
	case <-t.C:
	}
}

// shows: whether an item is a request that is shown here.
func (h *hub) shows(ctx context.Context, p Port, item string) bool {
	if !h.canSign() {
		return false
	}
	look, cancel := context.WithTimeout(ctx, showsTimeout)
	h.sync(look, p)
	cancel()
	if !h.flow.acquire(ctx) {
		return false
	}
	defer h.flow.release()
	return slices.ContainsFunc(h.flow.value, func(r *remote) bool { return r.item == item })
}

// listen follows the user's notifications in Flow. A stream of its own: the one that
// fills the bell depends on settings that mustn't hold back a request. What a
// notification says doesn't matter, the gate is looked at again.
func (h *hub) listen(ctx context.Context, p Port) {
	wait := time.Second
	for ctx.Err() == nil {
		if h.canSign() {
			started := time.Now()
			if err := h.connection(ctx, p); err != nil && ctx.Err() == nil {
				slog.Info("sudo approvals: notifications of Flow", "err", err)
			}
			if time.Since(started) > maxReconnect {
				wait = time.Second
			}
		}
		pause(ctx, wait, nil)
		most := 5 * time.Second
		if h.canSign() {
			most = maxReconnect
		}
		wait = min(wait*2, most)
	}
}

// connection is one to Flow's notifications, until it ends.
func (h *hub) connection(ctx context.Context, p Port) error {
	dialing, cancel := context.WithTimeout(ctx, dialTimeout)
	conn, err := p.Dial(dialing, flowService, "/v1/notifications/subscribe?dismiss=true")
	cancel()
	if err != nil {
		return err
	}
	defer conn.Close()
	defer context.AfterFunc(ctx, func() { conn.Close() })()
	conn.SetReadLimit(maxFlowNotice)
	signal(h.flowChanged) // whatever happened while there was no connection
	for h.canSign() {
		if err := conn.SetReadDeadline(time.Now().Add(flowSilence)); err != nil {
			return err
		}
		kind, message, err := conn.ReadMessage()
		if websocket.IsCloseError(err, websocket.CloseNormalClosure, websocket.CloseGoingAway, websocket.CloseNoStatusReceived) {
			return nil
		}
		if err != nil {
			return err
		}
		if kind != websocket.TextMessage {
			continue
		}
		var k keepalive
		if decodeFlow(message, &k) == nil && k.Type == "ping" {
			pong, err := encode(&keepalive{Type: "pong"})
			if err != nil {
				return err
			}
			if err := conn.SetWriteDeadline(time.Now().Add(dialTimeout)); err != nil {
				return err
			}
			if err := conn.WriteMessage(websocket.TextMessage, pong); err != nil {
				return err
			}
			continue
		}
		signal(h.flowChanged)
	}
	return nil
}

// ---- Answering ----

var errSignedOther = errors.New("This computer signed something else, so it wasn't sent.")

// answerRemote signs the user's decision and passes it to Flow.
func (h *hub) answerRemote(ctx context.Context, p Port, r *remote, approve bool) {
	defer signal(h.flowChanged)
	err := ctx.Err()
	if h.flow.acquire(ctx) {
		defer h.flow.release()
		err = h.signAndSubmit(ctx, p, r, approve)
	}
	if err != nil {
		slog.Warn("sudo approvals: no answer", "item", r.item, "err", err)
		h.change(func(a *approvals) []effect { return a.remoteFailed(r.key(), err.Error()) })
		return
	}
	h.flow.value = slices.DeleteFunc(slices.Clone(h.flow.value), func(o *remote) bool { return o.item == r.item })
	h.change(func(a *approvals) []effect { return a.resolved(r.key()) })
}

func (h *hub) signAndSubmit(ctx context.Context, p Port, r *remote, approve bool) error {
	said := decision(approve)
	got, err := h.askToSign(ctx, r.request.ID, &signFrame{Type: "sign", Request: r.bytes, Decision: said})
	if err != nil {
		return err
	}
	// Whether what was signed is this decision on this request.
	var s approvalStatement
	if decode(got.Statement, &s) != nil || s.Version != signedVersion || s.Purpose != purposeApprove ||
		s.MachineID != r.request.MachineID || s.RequestID != r.request.ID || s.RequestSHA256 != r.sha256 || s.Decision != said {
		return errSignedOther
	}
	verb, m := "reject", &verdict{Signature: signature(got)}
	if approve {
		verb, m.SubjectDigest = "approve", r.digest
	}
	body, err := encode(m)
	if err != nil {
		return err
	}
	if _, err = call(ctx, p, http.MethodPost, "/v1/items/"+r.item+"/"+verb, body); err != nil {
		return explainAnswer(err)
	}
	return nil
}

func signature(f *signedFrame) *approvalSignature {
	return &approvalSignature{KeyID: f.KeyID, Algorithm: f.Algorithm, Statement: f.Statement, Signature: f.Signature}
}

func explainAnswer(err error) error {
	var status statusError
	if !errors.As(err, &status) {
		return errors.New("Workflows can't be reached. If the request stays in the list, answer it again.")
	}
	switch status {
	case 401:
		return errors.New("You are signed out. Sign in to WorkFort and answer again.")
	case 403:
		return errors.New("You may not answer this request in Workflows.")
	case 404, 409, 422:
		return errors.New("Workflows didn't take the answer: the request has changed or isn't open any more.")
	}
	return fmt.Errorf("Workflows didn't take the answer (error %d).", int(status))
}
