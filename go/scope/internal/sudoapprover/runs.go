// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"log"
	"os"
	"slices"
	"time"
)

// How the requests go on that an admin has approved, for WorkFort on that admin's desktop.
//
// WorkFort asks for it with "runs". It then gets a "run" for each of the latest ones and for
// every change, and reads the output piece by piece with "run_output". A WorkFort that never
// asks gets none of this. An admin sees only what they approved themselves. Nobody else gets
// more than before: for the account that asked, own still decides.
//
// These messages are defined here, because Work-Fort/Proto doesn't have them: both ends are
// in this repository.

// runsShown is how long after the approval a run is sent: all of today, in any time zone,
// also on a day of 25 hours.
const runsShown = 25 * time.Hour

const runRunning = "running"

// runMessage is where an approved request stands ("run").
type runMessage struct {
	Type       string     `json:"type"`
	ID         string     `json:"id"`
	Host       string     `json:"host"`
	Requester  string     `json:"requester"`
	Argv       []string   `json:"argv"`
	IsScript   bool       `json:"is_script"`
	ApprovedAt time.Time  `json:"approved_at"`
	StartedAt  *time.Time `json:"started_at,omitempty"` // nil while it is still being checked.
	EndedAt    *time.Time `json:"ended_at,omitempty"`
	State      string     `json:"state"` // running, completed or not_run.
	ExitCode   *int32     `json:"exit_code,omitempty"`
	// TimedOut: it was stopped because its time was up.
	TimedOut bool    `json:"timed_out"`
	Reason   *string `json:"reason,omitempty"`
	// ResultRead: the account that asked was given the result.
	ResultRead bool `json:"result_read"`
}

// runOutputMessage is a part of the output, and the answer with it ("run_output").
type runOutputMessage struct {
	Type   string `json:"type"`
	ID     string `json:"id"`
	Stream string `json:"stream"`
	Offset uint64 `json:"offset"`
	// Size is how much there is so far.
	Size  uint64 `json:"size"`
	Data  []byte `json:"data"` // Empty at the end.
	Error string `json:"error,omitempty"`
}

// approvedBy: the admin uid approved it.
func (r *record) approvedBy(uid uint32) bool { return r.wasApproved() && *r.AnsweredUID == uid }

func (s *Service) runLine(r *record) []byte {
	m := runMessage{Type: "run", ID: r.ID, Host: s.host, Requester: r.Requester, Argv: r.Argv, IsScript: r.ScriptSHA256 != nil,
		ApprovedAt: *r.AnsweredAt, StartedAt: r.StartedAt, State: runRunning, TimedOut: r.TimedOut, ResultRead: r.ResultRead}
	if r.ended() {
		m.State, m.EndedAt, m.ExitCode, m.Reason = r.Phase, r.EndedAt, r.ExitCode, r.Reason
	}
	b, err := encode(m)
	if err != nil {
		log.Printf("can't encode a message: %v", err)
		return nil
	}
	return b
}

// followRuns sends the admin's latest runs, and from now on every change of one.
func (s *Service) followRuns(uid uint32, session uint64) *Refusal {
	s.mu.Lock()
	defer s.mu.Unlock()
	one := s.sessions[session]
	if s.admin(uid) == nil || one == nil {
		return s.notAdmin()
	}
	one.runs = true
	var runs []*record
	for _, r := range s.records {
		// Without the time, it was approved before the service noted that.
		if r.approvedBy(uid) && r.AnsweredAt != nil && (!r.ended() || time.Since(*r.AnsweredAt) < runsShown) {
			runs = append(runs, r)
		}
	}
	slices.SortFunc(runs, func(a, b *record) int { return earlier(*a.AnsweredAt, *b.AnsweredAt, a.ID, b.ID) })
	for _, r := range runs {
		if line := s.runLine(r); line != nil {
			one.queue(line)
		}
	}
	return nil
}

// tellRun tells the admin who approved it. Call it with the lock held.
func (s *Service) tellRun(r *record) {
	if r == nil || !r.wasApproved() || r.AnsweredAt == nil {
		return
	}
	var line []byte
	for id, one := range s.sessions {
		if !one.runs || !r.approvedBy(one.uid) {
			continue
		}
		if line == nil {
			if line = s.runLine(r); line == nil {
				return
			}
		}
		if s.admin(one.uid) == nil || !one.queue(line) {
			s.drop(id)
		}
	}
}

// runOutput is a part of the output of a run, for the admin who approved it.
func (s *Service) runOutput(uid uint32, line []byte) (*runOutputMessage, *Refusal) {
	f, err := parseFields(line)
	if err != nil {
		return nil, refuse("invalid", "the message can't be read")
	}
	m := &runOutputMessage{Type: "run_output", ID: f.text("id"), Stream: f.text("stream"), Offset: field[uint64](f, "offset", true)}
	if f.err != nil || m.Stream != stdout && m.Stream != stderr {
		return nil, refuse("invalid", "the message can't be read")
	}
	s.mu.Lock()
	admin, r := s.admin(uid), s.records[m.ID]
	s.mu.Unlock()
	if admin == nil {
		return nil, s.notAdmin()
	}
	if r == nil || !r.approvedBy(uid) {
		m.Error = "there is no such run"
		return m, nil
	}
	path := s.store.outputPath(r.ID, m.Stream)
	if r.Job != nil {
		path = s.jobs.outputPath(r.ID, m.Stream)
	}
	if info, err := os.Stat(path); err == nil {
		m.Size = uint64(info.Size())
	}
	data, no := readOutput(path, m.Offset)
	if no != nil {
		m.Error = no.Message
		return m, nil
	}
	m.Data = data
	return m, nil
}

// runMessages answers "runs" and "run_output". done is false for any other message.
func (s *Service) runMessages(uid uint32, session uint64, kind string, line []byte) (done bool, no *Refusal) {
	switch kind {
	case "runs":
		return true, s.followRuns(uid, session)
	case "run_output":
		m, no := s.runOutput(uid, line)
		if no != nil {
			return true, no
		}
		b, err := encode(m)
		if err != nil {
			return true, refuse("internal", "the output can't be sent")
		}
		s.send(session, b)
		return true, nil
	}
	return false, nil
}

// resultRead notes that the account that asked was given the result of an approved request.
func (s *Service) resultRead(uid uint32, id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, no := s.own(uid, id)
	if no != nil || !r.wasApproved() || r.ResultRead {
		return
	}
	next := r.clone()
	next.ResultRead = true
	if s.commit(next) == nil {
		s.tellRun(next)
	}
}
