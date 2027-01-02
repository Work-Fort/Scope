// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/loopback"
	"github.com/Work-Fort/Scope/go/scope/internal/thiscomputer"
	"github.com/Work-Fort/Scope/go/scope/internal/webview"
)

// The windows to let a Fort manage this computer, and for the notice before a restart.
const (
	enrollTitle                     = "Enroll this computer - WorkFort"
	enrollPage                      = "enroll-computer.html"
	enrollWidth, enrollHeight       = 540, 410
	enrollMinWidth, enrollMinHeight = 320, 300

	noticeTitle = "Restart - WorkFort"
	noticePage  = "restart-notice.html"
	// The height until the page has told its own, and what it can ask for.
	noticeWidth, noticeHeight       = 440, 190
	noticeMinWidth, noticeMinHeight = 320, 120
	noticeMaxHeight                 = 480
)

// computerCommands are the main page's. It runs the interfaces of the Forts' services, so
// it can look, and show the window to enroll. It can't enroll, and it can't restart.
var computerCommands = []string{"this_computer_status", "this_computer_enroll_open", "this_computer_details"}

// enrollCommands are for the window to enroll only, and noticeCommands for the notice.
var (
	enrollCommands = []string{"enroll_window_state", "enroll_window_enroll", "enroll_window_wait", "enroll_window_close"}
	noticeCommands = []string{"restart_notice_state", "restart_notice_fit", "restart_notice_later", "restart_notice_now", "restart_notice_cancel"}
)

// thisComputer is this computer as one that a Fort may manage. As with newBrowser, each
// window has a server of its own; their fields are the main thread's.
type thisComputer struct {
	app      *app
	computer *thiscomputer.Computer
	enroll   approvalWindow
	notice   approvalWindow
	changed  chan struct{}
}

// approvalWindow is a window with a server of its own.
type approvalWindow struct {
	window *webview.Window
	server *loopback.Server
	cancel context.CancelFunc // ends what the window asked for
}

func (w *approvalWindow) end() {
	if w.cancel != nil {
		w.cancel()
	}
	if w.server != nil {
		w.server.Close()
	}
	*w = approvalWindow{}
}

func (w *approvalWindow) close() {
	webview.Do(func() {
		if w.window != nil {
			w.window.Close()
		}
	})
}

func (t *thisComputer) init(a *app) {
	t.app, t.changed = a, make(chan struct{}, 1)
	t.computer = thiscomputer.New(thiscomputer.Options{Forts: t.forts, Address: t.address,
		Call: func(ctx context.Context, fort, method, path string, body []byte) (int, []byte, error) {
			return a.host.CallFort(ctx, fort, thiscomputer.Service, method, path, body)
		},
		Changed: func() {
			select {
			case t.changed <- struct{}{}:
			default:
			}
		}})
}

// forts are those with Devices that the user is signed in to, the shown one first.
func (t *thisComputer) forts(ctx context.Context) []thiscomputer.Fort {
	h := t.app.host
	out := []thiscomputer.Fort{}
	for _, f := range h.SignedInForts(ctx) {
		if !h.HasService(ctx, f, thiscomputer.Service) {
			continue
		}
		fort := thiscomputer.Fort{ID: f, Name: h.Label(ctx, f)}
		if f == h.Main() {
			out = slices.Insert(out, 0, fort)
		} else {
			out = append(out, fort)
		}
	}
	return out
}

// address is for a code from an admin, which comes without one.
func (t *thisComputer) address(ctx context.Context, fort string) string {
	base := t.app.host.ServiceAddress(ctx, fort, thiscomputer.Service)
	if u, err := url.Parse(base); err == nil && u.Scheme == "https" && strings.Trim(u.Path, "/") == "" {
		return base
	}
	return t.app.host.Address(ctx, fort)
}

// run follows the service and shows the notice, until ctx ends.
func (t *thisComputer) run(ctx context.Context) {
	t.app.work.Go(func() { t.computer.Run(ctx) })
	var due reminder
	for {
		key, at := t.computer.NoticeKey()
		show, again := due.next(key, at, time.Now())
		switch {
		case key == "":
			t.notice.close()
		case show:
			t.openNotice()
		}
		timer := time.NewTimer(again)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
			continue
		case <-t.changed:
		}
		timer.Stop()
		t.app.emit("workfort://this-computer", nil)
		webview.Do(func() {
			if t.notice.window != nil {
				t.notice.window.Send("workfort://restart-notice", nil)
			}
		})
	}
}

// reminder decides when the notice comes up: when it is new or has another time, and again
// 15 minutes and a minute before the restart.
type reminder struct {
	key  string
	left time.Duration // when it came up last
}

func (r *reminder) next(key string, at, now time.Time) (show bool, again time.Duration) {
	const check = 30 * time.Second // the clock may be set, and a laptop sleeps
	left := at.Sub(now)
	if key == "" {
		*r = reminder{}
		return false, check
	}
	show = key != r.key
	for _, before := range []time.Duration{15 * time.Minute, time.Minute} {
		show = show || left <= before && r.left > before
	}
	if show {
		*r = reminder{key, left}
	}
	return show, check
}

// invokeMain answers the main page.
func (t *thisComputer) invokeMain(ctx context.Context, command string, _ json.RawMessage) (any, error) {
	switch command {
	case "this_computer_status":
		return t.computer.Status(ctx), nil
	case "this_computer_details":
		return t.computer.Details(ctx), nil
	case "this_computer_enroll_open":
		if s := t.computer.Status(ctx); s.State != thiscomputer.NotManaged || !s.CanEnroll {
			return nil, errors.New("this computer can't be enrolled now")
		}
		t.openEnroll()
		return nil, nil
	}
	return nil, errors.New("unknown command")
}

// openEnroll shows the window. One that is open already stays as it is.
func (t *thisComputer) openEnroll() {
	webview.Do(func() {
		if t.enroll.window != nil {
			t.enroll.window.Show()
			return
		}
		err := t.serveEnroll()
		if err == nil {
			t.enroll.window, err = webview.Open(webview.Options{Title: enrollTitle, Page: t.enroll.server.Bootstrap(), HourCycle: t.app.cycle,
				Width: enrollWidth, Height: enrollHeight, MinWidth: enrollMinWidth, MinHeight: enrollMinHeight, Closed: t.enroll.end})
		}
		if err != nil {
			slog.Error("this computer: can't open the window to enroll", "error", err)
			t.enroll.end()
		}
	})
}

func (t *thisComputer) serveEnroll() (err error) {
	open, cancel := context.WithCancel(t.app.ctx)
	w := &enrollWindow{t: t, enrolling: t.computer.Enrolling(), open: open, close: t.enroll.close}
	t.enroll.cancel = cancel
	t.enroll.server, err = loopback.StartApproval(loopback.ApprovalPage(t.app.web, enrollPage), w.invoke, enrollCommands...)
	return err
}

// enrollWindow answers one window to enroll.
type enrollWindow struct {
	t         *thisComputer
	enrolling *thiscomputer.Enrolling
	open      context.Context // ends with the window
	close     func()
}

func (w *enrollWindow) invoke(ctx context.Context, command string, args json.RawMessage) (any, error) {
	type result struct {
		Result thiscomputer.Result `json:"result"`
	}
	switch command {
	case "enroll_window_state":
		return struct {
			Theme string              `json:"theme"`
			Forts []thiscomputer.Fort `json:"forts"`
		}{w.t.app.host.Theme(ctx), w.t.forts(ctx)}, nil
	case "enroll_window_enroll":
		var in struct {
			Fort string `json:"fort"`
			Code string `json:"code"`
		}
		if err := strict(args, &in); err != nil {
			return nil, err
		}
		// It goes on after this answer, if that is "checking".
		r, err := w.enrolling.Enroll(w.open, in.Fort, in.Code)
		return result{r}, err
	case "enroll_window_wait":
		r, err := w.enrolling.Wait(ctx)
		return result{r}, err
	case "enroll_window_close":
		w.close()
		return nil, nil
	}
	return nil, errors.New("unknown command")
}

func strict(args json.RawMessage, into any) error {
	d := json.NewDecoder(bytes.NewReader(args))
	d.DisallowUnknownFields()
	if d.Decode(into) != nil {
		return errors.New("the command has missing or unreadable arguments")
	}
	return nil
}

// openNotice shows the notice. It takes no keyboard: somebody may be typing elsewhere.
func (t *thisComputer) openNotice() {
	webview.Do(func() {
		if t.notice.window != nil {
			return
		}
		err := t.serveNotice()
		if err == nil {
			t.notice.window, err = webview.Open(webview.Options{Title: noticeTitle, Page: t.notice.server.Bootstrap(), HourCycle: t.app.cycle,
				Width: noticeWidth, Height: noticeHeight, MinWidth: noticeMinWidth, MinHeight: noticeMinHeight, Background: true, Closed: t.notice.end})
		}
		if err != nil {
			slog.Error("this computer: can't show the notice before a restart", "error", err)
			t.notice.end()
		}
	})
}

func (t *thisComputer) serveNotice() (err error) {
	t.notice.server, err = loopback.StartApproval(loopback.ApprovalPage(t.app.web, noticePage), t.invokeNotice, noticeCommands...)
	return err
}

func (t *thisComputer) invokeNotice(ctx context.Context, command string, args json.RawMessage) (any, error) {
	switch command {
	case "restart_notice_state":
		return struct {
			Theme  string               `json:"theme"`
			Notice *thiscomputer.Notice `json:"notice"`
		}{t.app.host.Theme(ctx), t.computer.Notice()}, nil
	case "restart_notice_fit":
		var in struct {
			Height int `json:"height"`
		}
		if err := strict(args, &in); err != nil {
			return nil, err
		}
		height := min(max(in.Height, noticeMinHeight), noticeMaxHeight)
		webview.Do(func() {
			if t.notice.window != nil {
				t.notice.window.Resize(noticeWidth, height)
			}
		})
		return nil, nil
	case "restart_notice_later":
		var in struct {
			Until time.Time `json:"until"`
		}
		if err := strict(args, &in); err != nil {
			return nil, err
		}
		return nil, t.computer.Later(in.Until)
	case "restart_notice_now":
		return nil, t.computer.RestartNow()
	case "restart_notice_cancel":
		t.computer.CancelRestart()
		return nil, nil
	}
	return nil, errors.New("unknown command")
}
