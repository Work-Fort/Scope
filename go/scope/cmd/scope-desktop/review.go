// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"context"
	"encoding/json"
	"log/slog"

	"github.com/Work-Fort/Scope/go/scope/internal/loopback"
	"github.com/Work-Fort/Scope/go/scope/internal/sudoapproval"
	"github.com/Work-Fort/Scope/go/scope/internal/webview"
)

// review is the window for agents' sudo requests. Each one has a server of its own
// that ends with it: other host name, cookie and token than the main window's, only the
// shell's own files, and the commands that approve, which the main window's server
// doesn't know. Its fields are the main thread's.
type review struct {
	app    *app
	window *webview.Window
	server *loopback.Server
}

// open shows the window. Without focus it takes no keyboard, and one that is open
// already stays as it is.
func (r *review) open(focus bool) {
	webview.Do(func() {
		if r.window != nil {
			if focus {
				r.window.Show()
			}
			return
		}
		if err := r.create(focus); err != nil {
			slog.Error("sudo approvals: can't open the window", "error", err)
			r.end()
			go r.app.sudo.Load().WindowClosed()
		}
	})
}

func (r *review) create(focus bool) (err error) {
	r.server, err = loopback.StartApproval(loopback.ApprovalPage(r.app.web, sudoapproval.WindowPage), func(ctx context.Context, command string, args json.RawMessage) (any, error) {
		return r.app.sudo.Load().InvokeReview(ctx, command, args)
	}, sudoapproval.ReviewCommands...)
	if err != nil {
		return err
	}
	r.window, err = webview.Open(webview.Options{Title: sudoapproval.WindowTitle, Page: r.server.Bootstrap(), HourCycle: r.app.cycle,
		Width: sudoapproval.WindowWidth, Height: sudoapproval.WindowHeight, MinWidth: sudoapproval.WindowMinWidth, MinHeight: sudoapproval.WindowMinHeight,
		Background: !focus, Closed: func() {
			r.end()
			go r.app.sudo.Load().WindowClosed()
		}})
	return err
}

func (r *review) end() {
	if r.server != nil {
		r.server.Close()
	}
	r.server, r.window = nil, nil
}

func (r *review) close() {
	webview.Do(func() {
		if r.window != nil {
			r.window.Close()
		}
	})
}

func (r *review) emit(event string, detail any) {
	webview.Do(func() {
		if r.window != nil {
			r.window.Send(event, detail)
		}
	})
}
