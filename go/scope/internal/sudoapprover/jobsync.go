// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// Shows this machine's fixed jobs to approvers elsewhere, and lets them switch one off.
//
// Each job has one item in the machine's instance in Flow, which stays in the step fixed_job
// for as long as the machine has the job. The machine writes the job's state and latest runs
// into its fields. An approver's device adds a signed RemoteJobDisableStatement; the machine
// checks it like any answer and says what became of it. Nothing in an item can switch a job
// on.

const (
	shownRuns = 10 // Runs of each job that approvers elsewhere see.
	// maxRunsText is the most text for those runs. Older ones are left out beyond it.
	maxRunsText = 128 * 1024
	// repeatWrite: the same fields aren't written again before this, whatever becomes of them
	// in Flow: each write is a hint, and with it the next pass.
	repeatWrite = time.Minute
)

type writtenFields struct {
	hash string
	at   time.Time
}

type seenOff struct{ hash, refused string }

// told is what this process did already, by item.
type told struct {
	written map[string]writtenFields
	// seen is the last statement that was dealt with, by hash, and why it didn't count.
	seen map[string]seenOff
}

func newTold() *told { return &told{map[string]writtenFields{}, map[string]seenOff{}} }

// reconcileJobs compares the jobs with their items and does what is missing. One job with a
// problem doesn't hold up the others; the first error is returned.
//
// Every Off is dealt with before anything is written, so that trouble with writing one job's
// item never keeps another job on.
func (s *Service) reconcileJobs(flow flowCalls, t *told) error {
	if s.config.Remote == nil {
		return nil
	}
	machine := s.config.Remote.MachineID
	names, err := JobNames(s.config.JobsDir)
	if err != nil {
		return refusedHere("the fixed jobs: %v", err)
	}
	items, err := flow.jobItems()
	if isRefusal(err) && len(names) == 0 {
		return nil // A workflow from before there were such items.
	}
	if err != nil {
		return err
	}
	items = slices.DeleteFunc(items, func(i jobItem) bool { return i.machineID != machine })
	gone := func(id string) bool { return !slices.ContainsFunc(items, func(i jobItem) bool { return i.id == id }) }
	maps.DeleteFunc(t.written, func(id string, _ writtenFields) bool { return gone(id) })
	maps.DeleteFunc(t.seen, func(id string, _ seenOff) bool { return gone(id) })

	var k keeper
	found := make([]*jobItem, len(names))
	for n, name := range names {
		of := slices.IndexFunc(items, func(i jobItem) bool { return i.jobName == name && i.step == jobStep })
		if of < 0 {
			of = slices.IndexFunc(items, func(i jobItem) bool { return i.jobName == name })
		}
		if of < 0 {
			continue
		}
		item := items[of]
		items = slices.Delete(items, of, of+1)
		found[n] = &item
		if err := s.takeOff(t, name, item); k.stops(err) {
			return err
		}
	}
	for n, name := range names {
		if err := s.publish(flow, t, machine, name, found[n]); k.stops(err) {
			return err
		}
	}
	// Of jobs that were removed, and copies.
	for _, i := range items {
		end := "withdrawn"
		if i.step == jobStep {
			end = jobRemoved
		}
		if err := flow.transition(i.id, i.step+"_"+end, "The machine has no such job"); k.stops(err) {
			return err
		}
	}
	return k.failed
}

// takeOff deals with the signed statement in a job's item, once.
func (s *Service) takeOff(t *told, name string, item jobItem) error {
	hash := sha([]byte(item.off))
	if item.off == "" || item.offSeen == hash || t.seen[item.id].hash == hash {
		return nil
	}
	signed := &wire.ApprovalSignature{}
	if wire.Decode([]byte(item.off), signed) != nil {
		signed = nil
	}
	refused, err := s.remoteJobOff(name, signed)
	if err != nil {
		return refusedHere("the job %s: %v", name, err)
	}
	t.seen[item.id] = seenOff{hash, refused}
	return nil
}

// publish writes a job's state and runs, and what became of the last statement.
func (s *Service) publish(flow flowCalls, t *told, machine, name string, item *jobItem) error {
	here := func(err error) error { return refusedHere("the job %s: %v", name, err) }
	if item == nil {
		id, err := flow.create(newItem{fmt.Sprintf("Fixed job %s on %s", name, machine),
			"The machine keeps this item up to date. See the job's runs and switch it off in WorkFort, under Sudo requests > Fixed Jobs.",
			map[string]string{"machine_id": machine, fieldJobName: name}})
		if err != nil {
			return err
		}
		item = &jobItem{id: id, step: "draft"}
	}
	seen, known := t.seen[item.id]
	if !known || seen.hash != sha([]byte(item.off)) {
		seen = seenOff{item.offSeen, item.offRefused}
	}
	state, runs, err := s.jobs.report(machine, name, shownRuns)
	if err != nil {
		return here(err)
	}
	stateText, err := wire.Encode(state)
	if err != nil {
		return here(err)
	}
	runsJSON, err := runsText(runs)
	if err != nil {
		return here(err)
	}
	changes := map[string]string{fieldState: string(stateText), fieldRuns: runsJSON, fieldOffSeen: seen.hash, fieldOffRefused: seen.refused}
	now := map[string]string{fieldState: item.state, fieldRuns: item.runs, fieldOffSeen: item.offSeen, fieldOffRefused: item.offRefused}
	maps.DeleteFunc(changes, func(name, value string) bool { return now[name] == value })
	if len(changes) > 0 {
		b, err := encode(changes)
		if err != nil {
			return here(err)
		}
		hash, last := sha(b), t.written[item.id]
		if last.hash != hash || time.Since(last.at) >= repeatWrite {
			if err := flow.setFields(item.id, changes); err != nil {
				return err
			}
			t.written[item.id] = writtenFields{hash, time.Now()}
		}
	}
	if item.step == jobStep {
		return nil
	}
	// Only now, so that approvers never see an item without a state.
	err = flow.transition(item.id, item.step+"_"+jobStep, "")
	var no *flowRefusal
	if errors.As(err, &no) {
		return &flowRefusal{no.status, no.text + " (does the workflow have the steps that flow-template prints now?)"}
	}
	return err
}

func runsText(runs []*wire.FixedJobRun) (string, error) {
	var text strings.Builder
	text.WriteByte('[')
	for _, run := range runs {
		b, err := wire.Encode(run)
		if err != nil {
			return "", err
		}
		if text.Len()+len(b)+2 > maxRunsText {
			break
		}
		if text.Len() > 1 {
			text.WriteByte(',')
		}
		text.Write(b)
	}
	text.WriteByte(']')
	return text.String(), nil
}
