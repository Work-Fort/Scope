// SPDX-License-Identifier: Apache-2.0

package sudoapproval

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net/http"
	"slices"
	"time"
)

// The fixed jobs of other machines: their latest runs, and Off. Each machine keeps an
// item for each of its jobs in Flow. What such an item says is unsigned: the page shows
// it as the machine's last report, and nothing is decided by it. Off is signed by the
// root service of this computer and checked by the machine; the job is shown as off only
// once the machine reports that. There is no way to switch a job on from here.

const (
	jobOffField   = "fixed_job_off"
	purposeJobOff = "workfort-remote-job-disable"
)

// jobFields are those that the page gets. It reads them itself (web/shell/src/sudo/jobs.ts).
var jobFields = []string{"machine_id", "job_name", "fixed_job_state", "fixed_job_runs", jobOffField, "fixed_job_off_seen", "fixed_job_off_refused"}

// jobItem is a job as its item in Flow has it. It never changes.
type jobItem struct {
	Item      string            `json:"item"` // the work item
	Fields    map[string]string `json:"fields"`
	updatedAt *time.Time
}

// jobs is what the page gets.
type jobs struct {
	Loaded bool      `json:"loaded"` // read at least once
	Items  []jobItem `json:"items"`
	// Failed is why the last look at Flow failed or was incomplete.
	Failed *string `json:"failed"`
	// Sending are the work items for which an Off is on its way to Flow.
	Sending []string `json:"sending"`
	// NotSent is why an Off given here didn't get to Flow, by work item.
	NotSent map[string]string `json:"not_sent"`
}

func (j *jobs) clone() *jobs {
	c := *j
	c.Items, c.Sending, c.NotSent = list(slices.Clone(j.Items)), list(slices.Clone(j.Sending)), maps.Clone(j.NotSent)
	if c.NotSent == nil {
		c.NotSent = map[string]string{}
	}
	return &c
}

// jobOff is the job to switch off, as the page showed it.
type jobOff struct {
	Item      *string `json:"item"`
	MachineID *string `json:"machine_id"`
	JobName   *string `json:"job_name"`
	Nonce     *string `json:"nonce"`
}

func (j *jobOff) complete() bool {
	return j != nil && j.Item != nil && j.MachineID != nil && j.JobName != nil && j.Nonce != nil
}

// loadJobs reads the jobs from Flow.
func (h *hub) loadJobs(ctx context.Context, p Port) {
	if !h.jobs.acquire(ctx) {
		return
	}
	defer h.jobs.release()
	found, all, err := readJobs(ctx, p, h.jobs.value)
	if all {
		h.jobs.value = found
	}
	if err != nil {
		slog.Info("sudo approvals: the fixed jobs can't be read", "err", err)
	}
	known := h.jobs.value
	h.changeJobs(func(j *jobs) {
		j.Items, j.Failed = known, nil
		if err == nil {
			j.Loaded = true
		} else {
			why := explainJob(err).Error()
			j.Failed = &why
		}
	})
}

// readJobs: with all, found is what there is now, though err may say that something is
// missing in it.
func readJobs(ctx context.Context, p Port, known []jobItem) (found []jobItem, all bool, err error) {
	rows, err := search(ctx, p, "step_id=fixed_job&state=open")
	if err != nil {
		return nil, false, err
	}
	for _, row := range rows {
		if !plain(row.ID) {
			continue
		}
		same := slices.IndexFunc(known, func(j jobItem) bool { return j.Item == row.ID && sameTime(j.updatedAt, row.UpdatedAt) })
		if same >= 0 {
			found = append(found, known[same])
			continue
		}
		var item workItem
		body, failed := call(ctx, p, http.MethodGet, "/v1/items/"+row.ID, nil)
		if failed == nil {
			failed = decodeFlow(body, &item)
		}
		switch {
		case isStatus(failed, http.StatusNotFound): // gone since it was listed
		case failed != nil:
			err = failed
		default:
			job := jobItem{Item: row.ID, Fields: map[string]string{}, updatedAt: row.UpdatedAt}
			for _, name := range jobFields {
				if s, ok := item.text(name); ok {
					job.Fields[name] = s
				}
			}
			found = append(found, job)
		}
	}
	return found, true, err
}

// switchOff signs that the job is switched off, and leaves that in its item for the
// machine.
func (h *hub) switchOff(ctx context.Context, p Port, job *jobOff) {
	item := *job.Item
	if !plain(item) {
		return
	}
	started := false
	h.changeJobs(func(j *jobs) {
		if started = !slices.Contains(j.Sending, item); started {
			j.Sending = append(j.Sending, item)
			delete(j.NotSent, item)
		}
	})
	if !started {
		return
	}
	err := h.signJobOff(ctx, p, job)
	if err != nil {
		slog.Warn("sudo approvals: a job isn't switched off", "item", item, "err", err)
	} else {
		// Before the button comes back, so that the page knows that the machine has yet
		// to answer.
		h.loadJobs(ctx, p)
	}
	h.changeJobs(func(j *jobs) {
		j.Sending = slices.DeleteFunc(j.Sending, func(i string) bool { return i == item })
		if err != nil {
			if j.NotSent == nil {
				j.NotSent = map[string]string{}
			}
			j.NotSent[item] = err.Error()
		}
	})
}

func (h *hub) signJobOff(ctx context.Context, p Port, job *jobOff) error {
	if !h.flow.acquire(ctx) { // one signature at a time
		return ctx.Err()
	}
	got, err := h.askToSign(ctx, *job.Nonce, &signJobOffFrame{Type: "sign_job_off",
		MachineID: *job.MachineID, JobName: *job.JobName, Nonce: *job.Nonce})
	h.flow.release()
	if err != nil {
		return err
	}
	var s jobOffStatement
	if decode(got.Statement, &s) != nil || s.Version != signedVersion || s.Purpose != purposeJobOff ||
		s.MachineID != *job.MachineID || s.JobName != *job.JobName || s.Nonce != *job.Nonce {
		return errSignedOther
	}
	signature, err := encode(signature(got))
	if err != nil {
		return err
	}
	body, err := encode(itemUpdate{FieldsPatch: map[string]string{jobOffField: string(signature)}})
	if err != nil {
		return err
	}
	if _, err = call(ctx, p, http.MethodPatch, "/v1/items/"+*job.Item, body); err != nil {
		return explainJob(err)
	}
	return nil
}

func explainJob(err error) error {
	var status statusError
	if !errors.As(err, &status) {
		return errors.New("Workflows can't be reached.")
	}
	switch status {
	case 401:
		return errors.New("You are signed out. Sign in to WorkFort and try again.")
	case 403:
		return errors.New("You may not do this in Workflows.")
	case 404:
		return errors.New("The machine doesn't have this job any more.")
	}
	return fmt.Errorf("Workflows refused it (error %d).", int(status))
}
