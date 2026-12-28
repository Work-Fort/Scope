// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"errors"
	"fmt"
	"log"
	"slices"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// Answers signed by an approver's device: signing them for the admins of this desktop, and
// checking those that come to this machine through Flow.
//
// Flow is not trusted. It can hold an answer back or make the approver answer again, but
// nothing it says approves or denies anything: only a signature by a device on this machine's
// list does, over a statement that names this machine and exactly this request.

const (
	// signedVersion is the version of the request and the statement.
	signedVersion = 1
	// approvalPurpose keeps a signature that was made for something else from approving
	// anything.
	approvalPurpose = "workfort-remote-approval"
	// jobOffPurpose is the same for switching a job off. There is none for switching one on.
	jobOffPurpose = "workfort-remote-job-disable"
	// maxInvalid: after this many answers that don't count, the request ends.
	maxInvalid = 3
)

// flowAnswer is an answer as Flow passes it on.
type flowAnswer struct {
	id string // Flow's ID for it.
	// decision is what Flow took it for: "approved" or "rejected".
	decision  string
	signature *wire.ApprovalSignature
}

type verdict int

const (
	counted verdict = iota // The request is decided.
	invalid                // Logged and ignored, with the reason for the approver.
	notOpenAnyMore
)

func isDecision(decision string) bool { return decision == "approve" || decision == "deny" }

// mismatch is why a statement with a valid signature is not an answer to this request. "": it
// is one.
func mismatch(s *wire.RemoteApprovalStatement, machineID string, r *record) string {
	switch {
	case s.Version != signedVersion || s.Purpose != approvalPurpose:
		return "what was signed is not an answer to a request"
	case s.MachineId != machineID:
		return "the answer is for another machine"
	case s.RequestId != r.ID:
		return "the answer is for another request"
	case s.RequestSha256 != r.Remote.RequestSHA256:
		return "the request that was signed differs from the one made here"
	case !isDecision(s.Decision):
		return "the answer is neither approve nor deny"
	}
	return ""
}

// Signing for the admins of this desktop.

// deviceKeyLine is the device_key message for a connected admin: their own key only.
func (s *Service) deviceKeyLine(admin *Account) []byte {
	key, err := s.keys.of(*admin)
	if err != nil {
		log.Printf("no signing key for %s: %v", admin.Name, err)
		return nil
	}
	return frameLine(&wire.SudoDeviceKey{Type: "device_key", KeyId: key.id, Algorithm: algorithm, PublicKey: key.public})
}

func (s *Service) signStatement(admin *Account, id string, statement wire.Message) (*wire.SudoSigned, *Refusal) {
	b, err := wire.Encode(statement)
	if err != nil {
		return nil, refuse("internal", err.Error())
	}
	key, err := s.keys.of(*admin)
	if err != nil {
		return nil, refuse("internal", err.Error())
	}
	signature, err := key.sign(b)
	if err != nil {
		return nil, refuse("internal", err.Error())
	}
	return &wire.SudoSigned{Type: "signed", Id: id, Statement: b, Signature: signature, KeyId: key.id, Algorithm: algorithm}, nil
}

// sign signs an admin's decision on another machine's request, with that admin's key. The
// statement is made here from the request, so nothing else can be signed. A refusal comes with
// the request's ID, if it has one.
func (s *Service) sign(uid uint32, request []byte, decision string) (*wire.SudoSigned, string, *Refusal) {
	signed, id, no := s.trySign(uid, request, decision)
	if no != nil {
		audit("sign_refused", nil, map[string]any{"uid": uid, "id": id, "decision": decision, "code": no.Code})
	}
	return signed, id, no
}

func (s *Service) trySign(uid uint32, request []byte, decision string) (*wire.SudoSigned, string, *Refusal) {
	r := &wire.RemoteApprovalRequest{}
	readable := wire.DecodeStrict(request, r) == nil && r.Id != ""
	id := ""
	if readable {
		id = r.Id
	}
	// Looked up now, not when the client connected.
	admin := s.admin(uid)
	switch {
	case admin == nil:
		return nil, id, s.notAdmin()
	case !readable:
		return nil, "", refuse("invalid", "the request can't be read")
	case r.Version != signedVersion:
		return nil, id, refuse("unsupported_version", "the request has a version that this machine doesn't know")
	case r.MachineId == "":
		return nil, id, refuse("invalid", "the request names no machine")
	case !isDecision(decision):
		return nil, id, refuse("invalid_decision", "the decision must be approve or deny")
	}
	sum := sha(request)
	signed, no := s.signStatement(admin, id, &wire.RemoteApprovalStatement{Version: signedVersion,
		Purpose: approvalPurpose, MachineId: r.MachineId, RequestId: id, RequestSha256: sum, Decision: decision})
	if no != nil {
		return nil, id, no
	}
	audit("signed", nil, map[string]any{"by": admin.Name, "uid": uid, "key_id": signed.KeyId, "machine_id": r.MachineId,
		"request_id": id, "request_sha256": sum, "decision": decision})
	return signed, id, nil
}

// signJobOff signs that an admin switches off a job of another machine, with that admin's key.
// The answer to it has the job's nonce as its ID.
func (s *Service) signJobOff(uid uint32, job *wire.SudoSignJobOff) (*wire.SudoSigned, *Refusal) {
	var signed *wire.SudoSigned
	no := s.notAdmin()
	// Looked up now, not when the client connected.
	if admin := s.admin(uid); admin != nil {
		if job.MachineId == "" || job.JobName == "" || job.Nonce == "" {
			no = refuse("invalid", "the machine, the job or its current value is missing")
		} else if signed, no = s.signStatement(admin, job.Nonce, &wire.RemoteJobOffStatement{Version: signedVersion,
			Purpose: jobOffPurpose, MachineId: job.MachineId, JobName: job.JobName, Nonce: job.Nonce}); no == nil {
			audit("signed_job_off", nil, map[string]any{"by": admin.Name, "uid": uid, "key_id": signed.KeyId,
				"machine_id": job.MachineId, "job": job.JobName})
			return signed, nil
		}
	}
	audit("sign_job_off_refused", nil, map[string]any{"uid": uid, "machine_id": job.MachineId, "job": job.JobName, "code": no.Code})
	return nil, no
}

// Answers through Flow.

// remoteAnswer takes an answer from Flow. why is the reason of invalid. An error means that it
// can't be checked at the moment; it then counts neither as valid nor as invalid.
func (s *Service) remoteAnswer(id string, answer flowAnswer) (v verdict, why string, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.expire()
	r := s.records[id]
	if r == nil || r.Phase != phaseOpen || r.Remote == nil {
		return notOpenAnyMore, "", nil
	}
	// Judged before the service stopped: not counted twice.
	if last := r.Remote.LastInvalid; last != nil && answer.id != "" && last[0] == answer.id {
		return invalid, last[1], nil
	}
	admin, keyID, approve, why, err := s.checkAnswer(r, answer)
	if err != nil {
		return 0, "", err
	}
	if why != "" {
		return invalid, why, s.invalidAnswer(id, answer, why)
	}
	if no := s.decide(id, admin, approve, &keyID); no != nil {
		return 0, "", errors.New(no.Message)
	}
	return counted, "", nil
}

// checkAnswer says who answered what with which device, or why the answer doesn't count. An
// error means that this can't be told now.
func (s *Service) checkAnswer(r *record, answer flowAnswer) (admin *Account, keyID string, approve bool, why string, err error) {
	if s.config.Remote == nil {
		return nil, "", false, "", errors.New("remote approval is off")
	}
	if answer.signature == nil {
		return nil, "", false, "the answer has no signature", nil
	}
	// 1. and 2. Signed by a device on the list, of an admin.
	admin, why, err = s.signer(answer.signature)
	if why != "" || err != nil {
		return nil, "", false, why, err
	}
	// 3. It is about this request.
	statement := &wire.RemoteApprovalStatement{}
	if wire.DecodeStrict(answer.signature.Statement, statement) != nil {
		return nil, "", false, "what was signed can't be read", nil
	}
	if why := mismatch(statement, s.config.Remote.MachineID, r); why != "" {
		return nil, "", false, why, nil
	}
	approve = statement.Decision == "approve"
	if approve && answer.decision != "approved" || !approve && answer.decision != "rejected" {
		return nil, "", false, "the signed decision differs from the one given in Flow", nil
	}
	// 4. The checks of a local approval follow: used once, on disk, before anything runs, and
	// everything is still as it was (run).
	return admin, answer.signature.KeyId, approve, "", nil
}

// signer says whose device made a valid signature, or why it doesn't count. What was signed
// still has to be checked. An error means that this can't be told now.
func (s *Service) signer(signed *wire.ApprovalSignature) (admin *Account, why string, err error) {
	// 1. The device is on the list, for someone who is an admin right now.
	device, err := s.devices.find(signed.KeyId)
	if err != nil {
		return nil, "", err
	}
	if device == nil {
		return nil, "the device is not on this machine's list", nil
	}
	key, err := device.key()
	if err != nil {
		return nil, "", err
	}
	account, err := s.accounts.ByName(device.User)
	if err != nil {
		return nil, "", err
	}
	var groups []string
	if account != nil {
		if groups, err = s.accounts.Groups(*account); err != nil {
			return nil, "", err
		}
	}
	if account == nil || !slices.Contains(groups, s.config.AdminGroup) {
		return nil, "the device's owner is not an admin of this machine", nil
	}
	// 2. The signature is valid for the algorithm stored with the key.
	if signed.Algorithm != device.Algorithm || !verify(device.Algorithm, key, signed.Statement, signed.Signature) {
		return nil, "the signature is not valid", nil
	}
	return account, "", nil
}

// remoteJobOff switches the job name off, if signed says so for this machine and the job's
// current nonce. why is why it doesn't count; an error means that this can't be told now.
func (s *Service) remoteJobOff(name string, signed *wire.ApprovalSignature) (why string, err error) {
	by, why, err := s.checkJobOff(name, signed)
	if err != nil {
		return "", err
	}
	var keyID any
	if signed != nil {
		keyID = signed.KeyId
	}
	if why != "" {
		audit("remote_job_off_refused", nil, map[string]any{"job": name, "why": why, "key_id": keyID})
	} else {
		audit("remote_job_off", nil, map[string]any{"job": name, "by": by, "key_id": keyID})
	}
	return why, nil
}

func (s *Service) checkJobOff(name string, signed *wire.ApprovalSignature) (by, why string, err error) {
	if s.config.Remote == nil {
		return "", "", errors.New("remote approval is off")
	}
	if signed == nil {
		return "", "it has no readable signature", nil
	}
	admin, why, err := s.signer(signed)
	if why != "" || err != nil {
		return "", why, err
	}
	statement := &wire.RemoteJobOffStatement{}
	switch {
	case wire.DecodeStrict(signed.Statement, statement) != nil:
		return "", "what was signed can't be read", nil
	case statement.Version != signedVersion || statement.Purpose != jobOffPurpose:
		return "", "what was signed doesn't switch a job off", nil
	case statement.MachineId != s.config.Remote.MachineID:
		return "", "it is for another machine", nil
	case statement.JobName != name:
		return "", "it is for another job", nil
	}
	// Compares the nonce and replaces it in one step.
	why, err = s.jobs.switchOff(name, statement.Nonce)
	return admin.Name, why, err
}

// invalidAnswer logs and counts an answer that doesn't count. The request stays open until
// there were maxInvalid of them. Call it with the lock held.
func (s *Service) invalidAnswer(id string, answer flowAnswer, why string) error {
	r := s.records[id]
	if r == nil || r.Remote == nil {
		return nil
	}
	next := r.clone()
	next.Remote.InvalidAnswers++
	next.Remote.LastInvalid = &[2]string{answer.id, why}
	times := next.Remote.InvalidAnswers
	if no := s.commit(next); no != nil {
		return errors.New(no.Message)
	}
	var keyID any
	if answer.signature != nil {
		keyID = answer.signature.KeyId
	}
	audit("remote_answer_refused", next, map[string]any{"why": why, "times": times, "answer": answer.id,
		"decision": answer.decision, "key_id": keyID})
	if times >= maxInvalid {
		s.end(id, phaseNotRun, because(fmt.Sprintf("%d answers were not valid; the last one: %s", times, why)))
		s.tellResolved(id, phaseNotRun)
	}
	return nil
}

// What the exchange with Flow needs.

// remotePart gives a request what approvers elsewhere sign for: the bytes that they see,
// written once. Both are nil when this machine doesn't use Flow.
func (s *Service) remotePart(r *wire.SudoRequest) ([]byte, *remoteState, error) {
	if s.config.Remote == nil {
		return nil, nil, nil
	}
	b, err := wire.Encode(&wire.RemoteApprovalRequest{Version: signedVersion, MachineId: s.config.Remote.MachineID,
		Id: r.Id, Host: r.Host, Requester: r.Requester, Cwd: r.Cwd, Executable: r.Executable, Argv: r.Argv,
		Script: r.Script, Warnings: r.Warnings, InlineApprove: r.InlineApprove, ExpiresAt: r.ExpiresAt,
		CreatedAt: r.CreatedAt, NotifyAgentId: r.NotifyAgentId, Details: r.Details})
	if err != nil {
		return nil, nil, err
	}
	return b, &remoteState{RequestSHA256: sha(b)}, nil
}

// remoteRecords are the requests that Flow must still hear about.
func (s *Service) remoteRecords() (found []*record) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, r := range s.records {
		if r.Remote != nil && !r.Remote.Closed {
			found = append(found, r)
		}
	}
	slices.SortFunc(found, func(a, b *record) int { return earlier(a.CreatedAt, b.CreatedAt, a.ID, b.ID) })
	return found
}

// updateRemote notes where a request stands in Flow.
func (s *Service) updateRemote(id string, change func(*remoteState)) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	r := s.records[id]
	if r == nil {
		return nil
	}
	next := r.clone()
	if next.Remote != nil {
		change(next.Remote)
	}
	if err := s.store.save(next); err != nil {
		return err
	}
	s.records[id] = next
	return nil
}

// itemLost: someone else ended the item of an open request in Flow. That answers nothing, so
// the request is filed again, but not without end.
func (s *Service) itemLost(id, item string) error {
	if err := s.updateRemote(id, func(r *remoteState) { r.Item = nil }); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if r := s.records[id]; r == nil || r.Phase != phaseOpen {
		return nil
	}
	return s.invalidAnswer(id, flowAnswer{id: "item " + item}, "its item was closed in Flow")
}

// remoteChanged: something changed for Flow, or may have changed in it. Can be called with any
// lock held.
func (s *Service) remoteChanged() {
	select {
	case s.remoteNews <- struct{}{}:
	default:
	}
}

// waitRemoteChange waits until something changed for Flow or in it, for limit at most.
func (s *Service) waitRemoteChange(limit time.Duration) {
	select {
	case <-s.remoteNews:
	case <-time.After(limit):
		// Both may be true, and what is known now is no news later.
		select {
		case <-s.remoteNews:
		default:
		}
	}
}
