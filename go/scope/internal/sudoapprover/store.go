// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"slices"
	"time"
	"unicode/utf8"
)

// Requests on disk, in root-owned files, so that they survive a restart.
//
// <state_dir>/requests/<id>/ holds request.json, for a script the copy that is shown and run
// (script), for a job what its preparation printed (details), the request as approvers
// elsewhere get it (request-remote), and what the command printed (stdout and stderr).

// The phases of a request.
const (
	phaseOpen      = "open"     // Waiting for an answer.
	phaseApproved  = "approved" // Used: approved, being checked. The command hasn't started.
	phaseStarted   = "started"  // The command may have started.
	phaseCompleted = "completed"
	phaseDenied    = "denied"
	phaseExpired   = "expired"
	phaseCancelled = "cancelled"
	phaseNotRun    = "not_run"
)

var phases = []string{phaseOpen, phaseApproved, phaseStarted, phaseCompleted, phaseDenied, phaseExpired, phaseCancelled, phaseNotRun}

// record is a request. Those in memory are never changed: a change is made to a copy, which
// takes the old one's place.
type record struct {
	ID            string   `json:"id"`
	UID           uint32   `json:"uid"`
	Requester     string   `json:"requester"`
	Target        Target   `json:"target"`
	Argv          []string `json:"argv"`
	ScriptSHA256  *string  `json:"script_sha256"`
	NotifyAgentID *string  `json:"notify_agent_id"`
	Warnings      []string `json:"warnings"`
	InlineApprove bool     `json:"inline_approve"`
	// Job is the run of a job that asks every time. It has the request's ID.
	Job *jobRequest `json:"job,omitempty"`
	// DetailsSHA256 is of what the job's preparation printed.
	DetailsSHA256 *string `json:"details_sha256,omitempty"`
	// Fingerprint is equal for identical requests.
	Fingerprint string     `json:"fingerprint"`
	CreatedAt   time.Time  `json:"created_at"`
	ExpiresAt   *time.Time `json:"expires_at"`
	Phase       string     `json:"phase"`
	AnsweredBy  *string    `json:"answered_by"`
	AnsweredUID *uint32    `json:"answered_uid"`
	// AnsweredAt and StartedAt are nil for a request from before they were noted.
	AnsweredAt *time.Time `json:"answered_at,omitempty"`
	StartedAt  *time.Time `json:"started_at,omitempty"`
	EndedAt    *time.Time `json:"ended_at"`
	ExitCode   *int32     `json:"exit_code"`
	Reason     *string    `json:"reason"`
	// TimedOut: it is the run of a job, stopped because its time was up.
	TimedOut bool `json:"timed_out,omitempty"`
	// ResultRead: the account that asked was given the result of what was approved.
	ResultRead bool `json:"result_read,omitempty"`
	// FinishedUnacked: WorkFort hasn't confirmed yet that it passed the end on to the agent.
	FinishedUnacked bool `json:"finished_unacked"`
	// Remote is where it stands in Flow. nil when this machine doesn't use Flow, or didn't
	// when the request was made.
	Remote *remoteState `json:"remote"`
}

type remoteState struct {
	// RequestSHA256 is of the exact bytes that approvers see and sign for (request-remote).
	RequestSHA256 string  `json:"request_sha256"`
	Item          *string `json:"item"` // The Flow item.
	// InvalidAnswers is how many answers didn't count.
	InvalidAnswers uint32 `json:"invalid_answers"`
	// LastInvalid is the last one of these: its ID in Flow, and why.
	LastInvalid *[2]string `json:"last_invalid"`
	// AnsweredWith is the device whose signed answer counted. nil when nobody answered, or an
	// admin did at this machine.
	AnsweredWith *string `json:"answered_with"`
	// Closed: the Flow item has ended too, or none is needed.
	Closed bool `json:"closed"`
}

type jobRequest struct {
	Name   string            `json:"name"`
	Inputs map[string]string `json:"inputs"`
}

// clone is a copy to change. What it points to is replaced and not changed, except Remote.
func (r *record) clone() *record {
	c := *r
	if r.Remote != nil {
		remote := *r.Remote
		c.Remote = &remote
	}
	return &c
}

func (r *record) ended() bool {
	return r.Phase != phaseOpen && r.Phase != phaseApproved && r.Phase != phaseStarted
}

// wasApproved: an admin approved it, also when it didn't run after all.
func (r *record) wasApproved() bool {
	return r.AnsweredUID != nil && slices.Contains([]string{phaseApproved, phaseStarted, phaseCompleted, phaseNotRun}, r.Phase)
}

func (r *record) answeredRemotely() bool { return r.Remote != nil && r.Remote.AnsweredWith != nil }

// wokenFromHere: finished tells the agent. Exactly one side wakes it: Flow does for a
// request that is filed there, unless an admin answered it here.
func (r *record) wokenFromHere() bool {
	return r.NotifyAgentID != nil && (r.Remote == nil || r.AnsweredUID != nil && !r.answeredRemotely())
}

type store struct{ requests string }

// readStored reads a JSON file of the state folder in which all these names must be.
func readStored(path string, to any, names ...string) error {
	text, err := os.ReadFile(path)
	if err != nil {
		return cause(err)
	}
	return parseStored(text, to, names...)
}

func parseStored(text []byte, to any, names ...string) error {
	var there map[string]json.RawMessage
	if err := json.Unmarshal(text, &there); err != nil {
		return err
	}
	for _, name := range names {
		if v, ok := there[name]; !ok || string(v) == "null" {
			return fmt.Errorf("missing field `%s`", name)
		}
	}
	return json.Unmarshal(text, to)
}

// openStore opens the store and reads every request in it. One that can't be read is left
// out, which means that it never runs. Half a request is removed, so that its ID is free
// again.
func openStore(stateDir string, trusted uint32) (*store, []*record, error) {
	requests, err := privateFolder(join(stateDir, "requests"), trusted)
	if err != nil {
		return nil, nil, err
	}
	// Scripts run from here, by this path.
	if !utf8.ValidString(requests) {
		return nil, nil, errors.New("state_dir is not valid UTF-8")
	}
	s := &store{requests}
	entries, err := os.ReadDir(requests)
	if err != nil {
		return nil, nil, at(requests, err)
	}
	var records []*record
	for _, e := range entries {
		id := e.Name()
		// A folder without a request.json: the service stopped while it stored or removed the
		// request. Any doubt means no.
		if _, err := os.Lstat(join(s.dir(id), "request.json")); e.IsDir() && missing(err) {
			if err := os.RemoveAll(s.dir(id)); err != nil {
				log.Printf("can't remove half of request %q: %v", id, err)
			} else {
				log.Printf("removed request %q, which was never fully stored", id)
			}
			continue
		}
		r, err := s.read(id)
		if err != nil {
			log.Printf("skipping request %q: %v", id, err)
			continue
		}
		records = append(records, r)
	}
	return s, records, nil
}

func (s *store) read(id string) (*record, error) {
	r := &record{}
	err := readStored(join(s.dir(id), "request.json"), r, "id", "uid", "requester", "target", "argv", "warnings",
		"inline_approve", "fingerprint", "created_at", "phase", "finished_unacked")
	switch {
	case err != nil:
		return nil, err
	case r.ID != id:
		return nil, errors.New("it has another request's ID")
	case !slices.Contains(phases, r.Phase):
		return nil, fmt.Errorf("unknown phase %q", r.Phase)
	case len(r.Argv) == 0:
		return nil, errors.New("it has no command")
	}
	return r, nil
}

func (s *store) dir(id string) string              { return join(s.requests, id) }
func (s *store) scriptPath(id string) string       { return join(s.dir(id), "script") }
func (s *store) detailsPath(id string) string      { return join(s.dir(id), "details") }
func (s *store) remotePath(id string) string       { return join(s.dir(id), "request-remote") }
func (s *store) outputPath(id, name string) string { return join(s.dir(id), name) }

// create stores a new request; request.json comes last, so half a request is none.
func (s *store) create(r *record, script, details *string, remote []byte) error {
	if err := os.Mkdir(s.dir(r.ID), 0o700); err != nil {
		return err
	}
	write := func() error {
		if script != nil {
			if err := writeAtomic(s.scriptPath(r.ID), []byte(*script), 0o400); err != nil {
				return err
			}
		}
		if details != nil {
			if err := writeAtomic(s.detailsPath(r.ID), []byte(*details), 0o400); err != nil {
				return err
			}
		}
		if remote != nil {
			if err := s.saveRemote(r.ID, remote); err != nil {
				return err
			}
		}
		if err := s.save(r); err != nil {
			return err
		}
		return syncDir(s.requests)
	}
	err := write()
	if err != nil {
		_ = os.RemoveAll(s.dir(r.ID))
	}
	return err
}

func (s *store) save(r *record) error {
	b, err := encodePretty(r)
	if err != nil {
		return err
	}
	return writeAtomic(join(s.dir(r.ID), "request.json"), b, 0o600)
}

func (s *store) remove(id string) error { return os.RemoveAll(s.dir(id)) }

// saveRemote stores the bytes that approvers elsewhere see and sign for.
func (s *store) saveRemote(id string, request []byte) error {
	return writeAtomic(s.remotePath(id), request, 0o400)
}

// remote are those bytes, if they are still what was stored.
func (s *store) remote(r *record) ([]byte, error) {
	b, err := os.ReadFile(s.remotePath(r.ID))
	if err != nil {
		return nil, fmt.Errorf("the request for Flow can't be read: %w", cause(err))
	}
	if r.Remote == nil || sha(b) != r.Remote.RequestSHA256 {
		return nil, errors.New("the request for Flow changed after it was made")
	}
	return b, nil
}

// script is the service's copy of the script, if it is still what was submitted.
func (s *store) script(r *record) (*string, error) {
	return unchangedText(s.scriptPath(r.ID), "the copy of the script", r.ScriptSHA256)
}

// details is what the preparation printed, if it is still that.
func (s *store) details(r *record) (*string, error) {
	return unchangedText(s.detailsPath(r.ID), "the preview", r.DetailsSHA256)
}

// unchangedText is the text of a file that was stored with this SHA-256; nil without one.
func unchangedText(path, what string, sum *string) (*string, error) {
	if sum == nil {
		return nil, nil
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("%s can't be read: %w", what, cause(err))
	}
	if sha(b) != *sum {
		return nil, fmt.Errorf("%s changed after the request was made", what)
	}
	if !utf8.Valid(b) {
		return nil, fmt.Errorf("%s is not valid UTF-8", what)
	}
	text := string(b)
	return &text, nil
}
