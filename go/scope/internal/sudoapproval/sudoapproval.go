// SPDX-License-Identifier: Apache-2.0

// Package sudoapproval approves agents' `sudo` commands at the machine (Linux): the
// desktop side of the root service in internal/sudoapprover. See docs/sudo-approver.md.
//
// The service decides everything; who may approve is up to it. Here the rules are about
// not approving by accident or by trickery:
//   - Only the approval window and a notification's own Approve button can approve. The
//     main window can't: it runs the web interfaces of the fort's services. So there are
//     two sets of commands, each for a server of its own.
//   - The approval window approves only the request that it has on display. A notification
//     offers Approve only when the service allows it. A click on its body opens Review.
//   - Nothing that opens by itself takes the keyboard focus.
//   - Of another machine's request, only what is in the bytes that get signed is shown,
//     never the title or description of its item in Flow.
package sudoapproval

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"slices"
	"sync"
)

// Events to the pages.
const (
	// ChangedEvent goes to both windows. It carries a Summary, never what is in a request.
	ChangedEvent = "workfort://sudo-approvals"
	// ChimeEvent goes to the main window. It carries only a number for the answer.
	ChimeEvent = "workfort://sudo-chime"
)

// The approval window, as it opens.
const (
	WindowTitle                     = "Sudo Requests - WorkFort"
	WindowPage                      = "sudo-approval.html"
	WindowWidth, WindowHeight       = 680, 620
	WindowMinWidth, WindowMinHeight = 360, 360
)

// MainCommands are all that the main window's page may call, with InvokeMain.
var MainCommands = []string{"sudo_approval_summary", "sudo_approval_open", "sudo_approval_can_sign", "sudo_approval_open_device",
	"sudo_approval_open_jobs", "sudo_approval_chimed"}

// ReviewCommands are for the approval window only, with InvokeReview.
var ReviewCommands = []string{"sudo_approval_state", "sudo_approval_request", "sudo_approval_show", "sudo_approval_answer",
	"sudo_approval_dismiss_notice", "sudo_approval_close", "sudo_approval_show_device", "sudo_approval_show_jobs",
	"sudo_approval_load_jobs", "sudo_approval_job_off", "sudo_approval_output"}

var (
	errReviewOnly  = errors.New("only the approval window can do this")
	errUnavailable = errors.New("Sudo approval isn't available on this system.")
	errArguments   = errors.New("the command has missing or unreadable arguments")
	errUnknown     = errors.New("unknown command")
)

// Options of a Service. The callbacks run one at a time, in order, on a goroutine of the
// Service; only CloseWindow may also come from InvokeReview. They must not wait for the
// Service. A nil one does nothing.
type Options struct {
	// Flow is the fort's services. nil: only this machine's requests, and no agent is
	// woken.
	Flow Port
	// FortName is what the user calls the fort of Flow, for the requests that come
	// through it. nil: not said.
	FortName func() string
	// OpenWindow opens the approval window or, with focus, brings it to the front.
	// Without focus it must not take the keyboard: someone may be typing elsewhere.
	// Call WindowClosed if it can't be opened.
	OpenWindow func(focus bool)
	// CloseWindow destroys the approval window, if it is open.
	CloseWindow func()
	// EmitMain and EmitReview send an event to the page of one window, if it is open.
	EmitMain, EmitReview func(event string, detail any)
	// MainOpen: whether the main window is there to play a sound. nil: always.
	MainOpen func() bool
	// SetTray updates the tray's entry.
	SetTray func(Summary)
	// Notifier makes what shows the toasts; it gets the function to report to. nil: the
	// desktop's notifications.
	Notifier func(report func(ToastEvent)) Notifier
}

// Service runs until Close. All methods work on nil, where there is no such service.
type Service struct {
	o      Options
	hub    *hub
	chimes chimes
	toasts Notifier
	ctx    context.Context
	stop   context.CancelFunc

	mu     sync.Mutex
	closed bool
	tasks  sync.WaitGroup
}

// Start connects to the root service, now or once there is one, and shows requests. It
// returns nil on a system other than Linux.
func Start(ctx context.Context, o Options) *Service {
	if !supported {
		return nil
	}
	s := start(ctx, o)
	s.do(func() { s.hub.stayConnected(s.ctx) })
	return s
}

// start does all but connect.
func start(ctx context.Context, o Options) *Service {
	s := &Service{o: o, hub: newHub()}
	s.ctx, s.stop = context.WithCancel(ctx)
	if o.Notifier != nil {
		s.toasts = o.Notifier(s.onToast)
	} else {
		s.toasts = newNotifier(s.ctx, s.do, s.onToast)
	}
	s.do(func() { s.apply() })
	if o.Flow != nil {
		s.do(func() { s.hub.follow(s.ctx, o.Flow) })
		s.do(func() { s.hub.listen(s.ctx, o.Flow) })
	}
	return s
}

func (s *Service) fortName() string {
	if s.o.FortName == nil {
		return ""
	}
	return s.o.FortName()
}

// do runs f on a goroutine that Close waits for.
func (s *Service) do(f func()) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.closed {
		s.tasks.Go(f)
	}
}

// Close ends the connection and waits. Not from a callback.
func (s *Service) Close() {
	if s == nil {
		return
	}
	s.stop()
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
	s.tasks.Wait()
}

// Summary is for the tray.
func (s *Service) Summary() Summary {
	if s == nil {
		return Summary{}
	}
	return s.hub.summary()
}

// Open opens the list, from the tray.
func (s *Service) Open() {
	if s != nil {
		s.hub.open(view{kind: viewList}, true)
	}
}

// WindowClosed must be called whenever the approval window is gone, whoever closed it.
func (s *Service) WindowClosed() {
	if s != nil {
		s.hub.windowClosed()
	}
}

// Shows tells whether an item in Flow is a request that is shown here, so that Flow's own
// notification about it doesn't pop up as well. It may take some seconds.
func (s *Service) Shows(ctx context.Context, item string) bool {
	return s != nil && s.o.Flow != nil && s.hub.shows(ctx, s.o.Flow, item)
}

// onToast: the user acted on a toast, or it couldn't offer buttons.
func (s *Service) onToast(e ToastEvent) {
	v := view{kind: viewList}
	if e.Key.Kind == KeyRequest {
		v = view{kind: viewReview, id: e.Key.ID}
	}
	switch {
	case e.Key.Kind == KeyRequest && e.Action == actionApprove:
		s.hub.answerToast(e.Key.ID, true)
	case e.Key.Kind == KeyRequest && e.Action == actionDeny:
		s.hub.answerToast(e.Key.ID, false)
	case e.Action != "":
		s.hub.open(v, true)
	case e.Key.Kind != KeyMessage: // without buttons a message is only to be read
		s.hub.open(v, false)
	}
}

// apply carries out what follows from each change, in order.
func (s *Service) apply() {
	silent, messages := true, 0
	// Only something new makes a sound, not a toast that is shown again.
	show := func(t Toast) {
		t.Silent, silent = silent, true
		s.toasts.Show(t)
	}
	s.hub.effects.each(s.ctx, func(e effect) {
		switch e := e.(type) {
		case chime:
			silent = s.chimes.handled(s.ctx, chimeTimeout, s.askChime)
		case showRequest:
			show(requestToast(e.frame, nil))
		case showRemote:
			t := requestToast(e.remote.frame(), e.remote)
			if name := s.fortName(); name != "" {
				t.Body += "\nFort: " + name
			}
			show(t)
		case showSummary:
			show(summaryToast(e.count))
		case answerRemote:
			s.do(func() { s.hub.answerRemote(s.ctx, s.o.Flow, e.remote, e.approve) })
		case closeRequest:
			s.toasts.Close(Key{Kind: KeyRequest, ID: e.id})
		case closeSummary:
			s.toasts.Close(Key{Kind: KeySummary})
		case tell:
			messages++
			s.toasts.Show(messageToast(messages, e.title, e.body))
		case openWindow:
			if s.o.OpenWindow != nil {
				s.o.OpenWindow(e.focus)
			}
		case closeWindow:
			s.closeWindow()
		case changed:
			if s.o.SetTray != nil {
				s.o.SetTray(e.summary)
			}
			for _, emit := range []func(string, any){s.o.EmitMain, s.o.EmitReview} {
				if emit != nil {
					emit(ChangedEvent, e.summary)
				}
			}
		case finished:
			s.do(func() { s.hub.passOn(s.ctx, s.o.Flow, e.frame) })
		}
	})
}

func (s *Service) closeWindow() {
	if s.o.CloseWindow != nil {
		s.o.CloseWindow()
	}
}

func (s *Service) askChime(id uint64) bool {
	if s.o.EmitMain == nil || s.o.MainOpen != nil && !s.o.MainOpen() {
		return false
	}
	s.o.EmitMain(ChimeEvent, id)
	return true
}

// InvokeMain answers the main window's page. It refuses every command of the approval
// window: the main one also runs the web interfaces of the fort's services.
func (s *Service) InvokeMain(_ context.Context, command string, args json.RawMessage) (any, error) {
	if slices.Contains(ReviewCommands, command) {
		return nil, errReviewOnly
	}
	if !slices.Contains(MainCommands, command) {
		return nil, errUnknown
	}
	if s == nil {
		return nil, errUnavailable
	}
	switch command {
	case "sudo_approval_summary":
		return s.hub.summary(), nil
	case "sudo_approval_open":
		s.Open()
	case "sudo_approval_can_sign":
		return s.hub.canSign(), nil
	case "sudo_approval_open_device":
		// In the approval window: in the main one, an interface of the fort could put
		// another key in its place.
		s.hub.open(view{kind: viewDevice}, true)
	case "sudo_approval_open_jobs":
		s.hub.open(view{kind: viewJobs}, true)
	case "sudo_approval_chimed":
		// All it can change is whether a toast makes a sound.
		var a struct {
			ID      *uint64 `json:"id"`
			Handled *bool   `json:"handled"`
		}
		if !arguments(args, &a) || a.ID == nil || a.Handled == nil {
			return nil, errArguments
		}
		s.chimes.answered(*a.ID, *a.Handled)
	}
	return nil, nil
}

// InvokeReview answers the approval window's page. Nothing else may reach it.
func (s *Service) InvokeReview(ctx context.Context, command string, args json.RawMessage) (any, error) {
	if !slices.Contains(ReviewCommands, command) {
		return nil, errUnknown
	}
	if s == nil {
		return nil, errUnavailable
	}
	var a struct {
		ID      *string `json:"id"`
		Approve *bool   `json:"approve"`
		Job     *jobOff `json:"job"`
		// Of the output.
		Stream *string `json:"stream"`
		Offset *uint64 `json:"offset"`
	}
	if !arguments(args, &a) {
		return nil, errArguments
	}
	switch command {
	case "sudo_approval_state":
		state := s.hub.snapshot()
		state.Fort = s.fortName()
		return state, nil
	case "sudo_approval_show":
		v := view{kind: viewList}
		if a.ID != nil {
			v = view{kind: viewReview, id: *a.ID, fromList: true}
		}
		s.hub.show(v)
	case "sudo_approval_show_device":
		s.hub.show(view{kind: viewDevice})
	case "sudo_approval_show_jobs":
		s.hub.show(view{kind: viewJobs})
	case "sudo_approval_close":
		s.closeWindow() // its request stays open
	case "sudo_approval_load_jobs":
		s.wait(func() { s.hub.loadJobs(s.ctx, s.o.Flow) })
	case "sudo_approval_job_off":
		if !a.Job.complete() {
			return nil, errArguments
		}
		s.wait(func() { s.hub.switchOff(s.ctx, s.o.Flow, a.Job) })
	default: // these need an ID
		if a.ID == nil {
			return nil, errArguments
		}
		switch command {
		case "sudo_approval_request":
			if d := s.hub.detail(*a.ID); d != nil { // else null: it isn't open any more
				return d, nil
			}
		case "sudo_approval_answer":
			if a.Approve == nil {
				return nil, errArguments
			}
			return nil, s.hub.tryAnswer(*a.ID, *a.Approve, false)
		case "sudo_approval_output":
			if a.Stream == nil || a.Offset == nil {
				return nil, errArguments
			}
			part, err := s.hub.readOutput(ctx, *a.ID, *a.Stream, *a.Offset)
			if err != nil {
				return nil, err
			}
			return part, nil
		case "sudo_approval_dismiss_notice":
			s.hub.change(func(st *approvals) []effect { return st.dismissNotice(*a.ID) })
		}
	}
	return nil, nil
}

// wait runs f to its end even if the page is gone meanwhile, so that Close waits for it.
func (s *Service) wait(f func()) {
	done := make(chan struct{})
	s.do(func() { defer close(done); f() })
	select {
	case <-done:
	case <-s.ctx.Done():
	}
}

func arguments(raw json.RawMessage, into any) bool {
	return len(bytes.TrimSpace(raw)) == 0 || json.Unmarshal(raw, into) == nil
}
