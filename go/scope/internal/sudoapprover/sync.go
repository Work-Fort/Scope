// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"fmt"
	"log"
	"slices"
	"strings"
	"time"
)

// Keeps this machine's requests and their items in Flow in step.
//
// One pass (reconcile) compares all of them and does whatever is missing, so it doesn't
// matter what was interrupted, or for how long Flow was away. It runs when something changed
// here, when Flow hints at a change, and once a minute anyway.
//
// An item goes draft -> waiting (the gate) -> approved or refused, and back to waiting after
// an answer that didn't count. It ends in the step named by outcome. Transitions are called
// <from>_<to>.

const (
	interval = time.Minute // How often to look without a hint.
	maxRetry = time.Minute
	// minPause is the least time between two passes when one failed, whatever Flow hints.
	minPause = time.Second
	// subjectKind is the kind of the approval subject, by which WorkFort finds these gates.
	subjectKind = "workfort-remote-approval"
	// fieldRefusal has the reason why the last answer didn't count.
	fieldRefusal = "last_answer_refused"
)

// outcome is how a request ended, as a step of the workflow, and a text for its history. ""
// while it isn't settled for approvers elsewhere.
func outcome(r *record) (step, why string) {
	by := "nobody"
	if r.AnsweredBy != nil {
		by = *r.AnsweredBy
	}
	if r.AnsweredUID != nil && !r.answeredRemotely() {
		// At once, so that the popups elsewhere close.
		return "answered_locally", by + " answered at the machine"
	}
	switch r.Phase {
	case phaseCompleted:
		if r.ExitCode != nil {
			return "completed", fmt.Sprintf("The command ended with exit code %d", *r.ExitCode)
		}
		return "completed", "The command ended; its exit code is unknown"
	case phaseDenied:
		return "denied", "Denied by " + by
	case phaseExpired:
		return "expired", "Nobody answered in time"
	case phaseCancelled:
		return "withdrawn", "The requester withdrew it"
	case phaseNotRun:
		switch {
		case r.AnsweredUID != nil:
			return "not_run", "Approved, but a check on the machine failed, so nothing ran"
		case r.Remote != nil && r.Remote.InvalidAnswers >= maxInvalid:
			return "not_run", fmt.Sprintf("%d answers were not valid, so nothing ran", maxInvalid)
		}
		return "not_run", "It ended before anyone could answer, so nothing ran"
	}
	return "", ""
}

// waking are the steps in which Flow wakes the agent. The others are told from here, or were
// the agent's own doing.
var waking = []string{"completed", "denied", "expired", "not_run"}

// keeper lets one refused call not hold up the others: it keeps the first one for another
// try.
type keeper struct{ failed error }

// stops says whether Flow is away, so that nothing else is worth a try.
func (k *keeper) stops(err error) bool {
	if err == nil {
		return false
	}
	if isRefusal(err) {
		if k.failed == nil {
			k.failed = err
		}
		return false
	}
	return true
}

// reconcile compares everything and does what is missing. The first error is returned.
func (s *Service) reconcile(flow flowCalls) error {
	if s.config.Remote == nil {
		return nil
	}
	machine := s.config.Remote.MachineID
	items, err := flow.openItems()
	if err != nil {
		return err
	}
	var k keeper
	// Read after the items, so that no item is of a request unknown here.
	for _, r := range s.remoteRecords() {
		var item *flowItem
		if n := findItem(items, machine, r); n >= 0 {
			one := items[n]
			item, items = &one, slices.Delete(items, n, n+1)
		}
		if err := s.settle(flow, r, item); k.stops(err) {
			return err
		}
	}
	// Copies, and what an earlier installation left. No approver should see them. Half-made
	// items of jobs are for reconcileJobs.
	for _, i := range items {
		if i.machineID != machine || i.jobName != "" {
			continue
		}
		if err := flow.transition(i.id, i.step+"_withdrawn", "The machine has no such open request"); k.stops(err) {
			return err
		}
	}
	return k.failed
}

// findItem finds the request's item: the one that was noted, whatever its fields say now, or,
// if the service stopped before it could note it, one that names the request. -1: none.
func findItem(items []flowItem, machine string, r *record) int {
	if noted := r.Remote.Item; noted != nil {
		return slices.IndexFunc(items, func(i flowItem) bool { return i.id == *noted })
	}
	best := -1
	for n, i := range items {
		if i.machineID == machine && i.requestID == r.ID && i.requestSHA256 == r.Remote.RequestSHA256 &&
			(best < 0 || slices.Index(openSteps, i.step) >= slices.Index(openSteps, items[best].step)) {
			best = n
		}
	}
	return best
}

// settle does the next thing for one request.
func (s *Service) settle(flow flowCalls, r *record, item *flowItem) error {
	note := func(change func(*remoteState)) error {
		if err := s.updateRemote(r.ID, change); err != nil {
			return unavailable(fmt.Errorf("where it stands can't be stored: %w", err))
		}
		return nil
	}
	closed := func(remote *remoteState) { remote.Closed = true }
	end, why := outcome(r)
	switch noted := r.Remote.Item; {
	case item != nil:
		if noted == nil || *noted != item.id {
			if err := note(func(remote *remoteState) { remote.Item = &item.id }); err != nil {
				return err
			}
		}
	case noted != nil:
		// Not among the open ones. It may have moved while they were listed; but Flow may also
		// go on leaving it out, so this mustn't ask for a pass at once.
		now, err := flow.item(*noted)
		if err != nil {
			return err
		}
		if now != nil && slices.Contains(openSteps, now.step) {
			return refusedHere("the open item %s is missing from the list", *noted)
		}
		if r.Phase == phaseOpen {
			if err := s.itemLost(r.ID, *noted); err != nil {
				return unavailable(err)
			}
		} else if end != "" {
			return note(closed) // Ended before the service could note it.
		}
		return nil
	default:
		// A request that ended before Flow heard of it is only filed if Flow has to wake the
		// agent.
		if end != "" && (r.NotifyAgentID == nil || !slices.Contains(waking, end)) {
			return note(closed)
		}
		if end == "" && r.Phase != phaseOpen {
			return nil
		}
		id, err := flow.create(itemFor(s.config.Remote.MachineID, r))
		if err != nil {
			return err
		}
		if err := note(func(remote *remoteState) { remote.Item = &id }); err != nil {
			return err
		}
		item = &flowItem{id: id, step: "draft"}
	}
	if end != "" {
		if err := flow.transition(item.id, item.step+"_"+end, why); err != nil {
			return err
		}
		return note(closed)
	}
	if r.Phase != phaseOpen {
		return nil // Approved with a device; the item ends with the command.
	}
	switch item.step {
	case "draft":
		return s.file(flow, r, item)
	case "approved", "refused":
		return s.judge(flow, r, item)
	}
	return nil
}

func itemFor(machine string, r *record) newItem {
	fields := map[string]string{"machine_id": machine, "request_id": r.ID, "request_sha256": r.Remote.RequestSHA256}
	if r.NotifyAgentID != nil {
		fields["notify_agent_id"] = *r.NotifyAgentID
	}
	return newItem{"Approve a command as root on " + machine,
		"The attached file is the request. Review and answer it in WorkFort: only an answer signed by an approver's device counts.", fields}
}

// file attaches the request, unless that was done already, and shows it to the approvers.
func (s *Service) file(flow flowCalls, r *record, item *flowItem) error {
	b, err := s.store.remote(r)
	if err != nil {
		return refusedHere("request %s: %v", r.ID, err) // Never shown to anyone then.
	}
	file := attachment{r.Remote.RequestSHA256 + ".json", int64(len(b))}
	there, err := flow.attachments(item.id)
	if err != nil {
		return err
	}
	if !slices.Contains(there, file) {
		if err := flow.attach(item.id, file.name, b); err != nil {
			return err
		}
	}
	return flow.transition(item.id, "draft_waiting", "")
}

// judge takes the answer that moved the item out of the gate. One that doesn't count moves it
// back in, with the reason.
func (s *Service) judge(flow flowCalls, r *record, item *flowItem) error {
	answer, err := flow.lastAnswer(item.id)
	if err != nil {
		return err
	}
	v, why, err := s.remoteAnswer(r.ID, answer)
	if err != nil {
		return refusedHere("an answer can't be checked: %v", err)
	}
	if v != invalid || !s.isOpen(r.ID) {
		// Decided or ended: the next pass, which that has already asked for, closes the item.
		return nil
	}
	// Not again if only the transition failed: each change is a hint, and with it the next
	// pass.
	if item.lastRefusal != why {
		if err := flow.setFields(item.id, map[string]string{fieldRefusal: why}); err != nil {
			return err
		}
	}
	return flow.transition(item.id, item.step+"_waiting", "The answer didn't count: "+why)
}

// pass does the requests, then the jobs. Trouble with a request, of whatever kind, doesn't
// keep a job from being switched off.
func (s *Service) pass(flow flowCalls, t *told) error {
	requests := s.reconcile(flow)
	jobs := s.reconcileJobs(flow, t)
	if requests != nil {
		return requests
	}
	return jobs
}

// Exchange exchanges with Flow until the process ends, if this machine uses it.
func (s *Service) Exchange() {
	if s.config.Remote == nil {
		return
	}
	go s.follow()
	t, r := newTold(), retries{}
	for {
		flow, err := newFlowClient(s.config.Remote, s.trusted)
		if err != nil {
			err = unavailable(err)
		} else {
			err = s.pass(flow, t)
			flow.close()
		}
		if err != nil {
			s.pause(err, r.failed(err.Error()))
			continue
		}
		r.worked("Flow has this machine's requests")
		s.waitRemoteChange(interval)
	}
}

// pause waits after a pass that failed. If only single calls were refused, a hint ends it
// early: the other requests shouldn't wait for the one with the problem.
func (s *Service) pause(failed error, delay time.Duration) {
	if !isRefusal(failed) {
		time.Sleep(delay)
		return
	}
	time.Sleep(min(delay, minPause))
	s.waitRemoteChange(max(0, delay-minPause))
}

// follow listens for hints. Without them, the requests are still looked at once a minute.
func (s *Service) follow() {
	var r retries
	for {
		since := time.Now()
		flow, err := newFlowClient(s.config.Remote, s.trusted)
		if err == nil {
			err = flow.follow(s.remoteChanged)
			flow.close()
		}
		if time.Since(since) > maxRetry {
			r = retries{}
		}
		why := "the stream ended"
		if err != nil {
			why = err.Error()
		}
		time.Sleep(r.failed("events from Flow: " + why))
	}
}

// retries waits longer after each failure, and logs each new one once.
type retries struct {
	failures int
	said     string
}

func (r *retries) failed(why string) time.Duration {
	if r.said != why {
		log.Print(why)
		r.said = why
	}
	r.failures++
	return min(time.Second<<min(r.failures-1, 6), maxRetry)
}

func (r *retries) worked(what string) {
	if r.failures > 0 || r.said == "" {
		log.Print(what)
		r.said = what
	}
	r.failures = 0
}

// FlowTemplate is the workflow and the rule that this machine's instance in Flow needs, for
// whoever sets it up: template is the body of PATCH /v1/templates/{id}, and rules belong to
// the instance.
func FlowTemplate(c *RemoteConfig, approverRole string) ([]byte, error) {
	type object = map[string]any
	transitionID := func(key string) string { return fmt.Sprintf("trn_sudo_%s_%s", c.MachineID, key) }
	spaced := func(key string) string { return strings.ReplaceAll(key, "_", " ") }
	var steps, transitions []object
	hooks := []object{}
	for position, key := range slices.Concat(openSteps, waking, []string{"answered_locally", "withdrawn", jobStep, jobRemoved}) {
		step := object{"id": c.StepID(key), "key": key, "name": spaced(key), "type": "task", "position": position}
		if key == "waiting" {
			step["type"] = "gate"
			step["approval"] = object{
				"mode": "any", "required_approvers": 1, "approver_role_id": approverRole,
				"rejection_step_id": c.StepID("refused"), "require_signature": true,
				// Lets the machine, which is no approver, end what waits.
				"allow_non_approver_close": true,
				"subject":                  object{"kind": subjectKind, "ref": "{{field.request_sha256}}"},
			}
		}
		steps = append(steps, step)
	}
	moves := [][2]string{{"draft", "waiting"}, {"waiting", "approved"}, {"waiting", "refused"}, {"approved", "waiting"},
		{"refused", "waiting"}, {"approved", "completed"}, {"refused", "denied"}}
	for _, from := range openSteps {
		// Never to a step that says that somebody approved or denied.
		for _, to := range []string{"expired", "not_run", "answered_locally", "withdrawn"} {
			moves = append(moves, [2]string{from, to})
		}
	}
	moves = append(moves, [2]string{"draft", jobStep}, [2]string{jobStep, jobRemoved})
	for _, m := range moves {
		key := m[0] + "_" + m[1]
		transitions = append(transitions, object{"id": transitionID(key), "key": key, "name": spaced(key),
			"from_step_id": c.StepID(m[0]), "to_step_id": c.StepID(m[1])})
		if m[0] == "waiting" && !slices.Contains(openSteps, m[1]) {
			hooks = append(hooks, object{"id": fmt.Sprintf("hook_sudo_%s_%s", c.MachineID, key),
				"transition_id": transitionID(key), "event": "transition", "adapter_type": "flow",
				"action": "close_without_publishing"})
		}
	}
	ends, err := encode(waking)
	if err != nil {
		return nil, err
	}
	return encodePretty(object{
		"template": object{"steps": steps, "transitions": transitions, "integration_hooks": hooks},
		"rules": []object{{
			"key": "tell_requester", "on": "item.entered_step",
			"when": fmt.Sprintf(`to_step in %s && has(item.fields.notify_agent_id) && item.fields.notify_agent_id != ""`, ends),
			"do": []object{{"wake": object{
				"agent_id": "{{item.fields.notify_agent_id}}",
				"prompt": "A sudo request of yours has ended. Its ID is the field request_id of the work item of this wake " +
					"(flow items get <work_item_id>). On the machine where you made it, read the result with: " +
					"workfort-sudo-approve --output <request_id>",
			}}},
		}},
	})
}
