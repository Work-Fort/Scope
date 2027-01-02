// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"slices"
	"sync"

	"github.com/Work-Fort/Scope/go/scope/internal/browserbridge"
	"github.com/Work-Fort/Scope/go/scope/internal/loopback"
	"github.com/Work-Fort/Scope/go/scope/internal/webview"
)

// The window where the user chooses the files that an agent may upload in a shared tab.
const (
	shareFilesTitle     = "Share Files - WorkFort"
	shareFilesPage      = "share-files.html"
	shareFilesWidth     = 560
	shareFilesHeight    = 470 // until the page has told its own
	shareFilesMinHeight = 160
	shareFilesMaxHeight = 4000
	shareFilesMinWidth  = 360

	// shareFilesChanged tells the page to ask again what the window is about.
	shareFilesChanged = "workfort:share-files"
)

// shareFilesCommands are for that window only.
var shareFilesCommands = []string{"share_files_theme", "share_files_get", "share_files_fit", "share_files_add_files",
	"share_files_add_folder", "share_files_remove", "share_files_save", "share_files_cancel"}

// fileShare lets the user choose, in a window that is there for one shared tab at a time. As
// with review, it has a server of its own, so no fort's service can share a file. Nothing is
// shared before the user saves, and the page never gets a path or names one.
type fileShare struct {
	tabs  func() *sharedTabs
	theme func(context.Context) string
	// main runs f on the main thread, later.
	main func(f func())
	// pick shows the system's own dialog.
	pick func(folder bool, done func(paths []string, err error))
	// show opens the window, or tells the one that is open that something is different; front
	// also brings it to the front. close closes it. Both are for the main thread.
	show  func(front bool) error
	close func()
	fit   func(height int)
	// openWindow is webview.Open.
	openWindow func(webview.Options) (*webview.Window, error)

	mu    sync.Mutex
	draft *fileDraft // nil: no window

	// These are the main thread's.
	app    *app
	window *webview.Window
	server *loopback.Server
}

// fileDraft is what the user has chosen so far. Its fields are guarded by fileShare.mu.
type fileDraft struct {
	tab     string
	agent   string
	origins []string
	any     bool
	// sharing: files were shared when the window opened.
	sharing bool
	items   []browserbridge.SharedItem
	sizes   map[string]itemSize // by the item's ID
}

type itemSize struct {
	files int
	bytes int64
}

func (f *fileShare) init(a *app) {
	f.app, f.main = a, webview.Do
	f.tabs = func() *sharedTabs { return a.browsers.tabs }
	f.theme = func(ctx context.Context) string { return a.host.Theme(ctx) }
	f.openWindow = webview.Open
	f.show, f.close, f.fit = f.showWindow, f.closeWindow, f.fitWindow
	f.pick = func(folder bool, done func([]string, error)) {
		if !folder {
			webview.PickFiles("Add files", done)
			return
		}
		webview.PickFolder("Add folder", func(path string, err error) {
			if path == "" {
				done(nil, err)
				return
			}
			done([]string{path}, err)
		})
	}
}

// open is for the user's click in the extension. It returns at once.
func (f *fileShare) open(tab string) {
	f.main(func() {
		f.mu.Lock()
		if f.draft == nil || f.draft.tab != tab {
			f.draft = f.tabs().draft(tab)
		}
		there := f.draft != nil
		f.mu.Unlock()
		if !there {
			f.close()
			return
		}
		if err := f.show(true); err != nil {
			slog.Error("share files: can't open the window", "error", err)
			f.closed()
		}
	})
}

// refresh closes the window when its tab isn't shared any more, and tells it about another
// agent. It returns at once.
func (f *fileShare) refresh() {
	f.main(func() {
		f.mu.Lock()
		d := f.draft
		if d == nil {
			f.mu.Unlock()
			return
		}
		agent, there := f.tabs().agent(d.tab)
		changed := agent != d.agent
		d.agent = agent
		if !there {
			f.draft = nil
		}
		f.mu.Unlock()
		switch {
		case !there:
			f.close()
		case changed:
			_ = f.show(false) // it is open
		}
	})
}

// closed: the window is gone, and what wasn't saved with it.
func (f *fileShare) closed() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.draft = nil
}

// finish closes the window, if it still shows this draft.
func (f *fileShare) finish(d *fileDraft) {
	f.main(func() {
		f.mu.Lock()
		ours := f.draft == d
		if ours {
			f.draft = nil
		}
		f.mu.Unlock()
		if ours {
			f.close()
		}
	})
}

// sharedFiles is what the page shows.
type sharedFiles struct {
	// Tab is only for telling one tab from another.
	Tab     string       `json:"tab"`
	Agent   string       `json:"agent"`
	Origins []string     `json:"origins"`
	Any     bool         `json:"any"`
	Sharing bool         `json:"sharing"`
	Items   []sharedItem `json:"items"`
}

type sharedItem struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Folder bool   `json:"folder"`
	Files  int    `json:"files"`
	Bytes  int64  `json:"bytes"`
}

// state measures what is new in the draft first.
func (f *fileShare) state(ctx context.Context, d *fileDraft) (*sharedFiles, error) {
	f.mu.Lock()
	items := slices.Clone(d.items)
	sizes := map[string]itemSize{}
	for _, i := range items {
		if size, ok := d.sizes[i.ID]; ok {
			sizes[i.ID] = size
		}
	}
	f.mu.Unlock()
	for _, i := range items {
		if _, ok := sizes[i.ID]; ok {
			continue
		}
		files, bytes, err := i.Size(ctx)
		if err != nil {
			return nil, err
		}
		sizes[i.ID] = itemSize{files, bytes}
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	out := &sharedFiles{Tab: d.tab, Agent: d.agent, Origins: d.origins, Any: d.any, Sharing: d.sharing, Items: []sharedItem{}}
	for id, size := range sizes {
		d.sizes[id] = size
	}
	for _, i := range d.items {
		size := d.sizes[i.ID]
		out.Items = append(out.Items, sharedItem{ID: i.ID, Name: i.Name(), Folder: i.Folder, Files: size.files, Bytes: size.bytes})
	}
	return out, nil
}

func (f *fileShare) invoke(ctx context.Context, command string, args json.RawMessage) (any, error) {
	if !slices.Contains(shareFilesCommands, command) {
		return nil, errors.New("unknown command")
	}
	if command == "share_files_theme" {
		return f.theme(ctx), nil
	}
	f.mu.Lock()
	d := f.draft
	f.mu.Unlock()
	if command == "share_files_get" {
		if d == nil {
			return nil, nil
		}
		return f.state(ctx, d)
	}
	var in struct {
		Tab    string `json:"tab"`
		Item   string `json:"item"`
		Any    bool   `json:"any"`
		Height int    `json:"height"`
	}
	r := json.NewDecoder(bytes.NewReader(args))
	r.DisallowUnknownFields()
	if r.Decode(&in) != nil {
		return nil, errors.New("the command has missing or unreadable arguments")
	}
	if command == "share_files_fit" {
		f.fit(min(max(in.Height, shareFilesMinHeight), shareFilesMaxHeight))
		return nil, nil
	}
	// It is about what the user saw, not about a tab that has taken its place.
	if d == nil || in.Tab != d.tab {
		return nil, errors.New("this tab is not in the window any more")
	}
	switch command {
	case "share_files_add_files", "share_files_add_folder":
		if err := f.add(ctx, d, command == "share_files_add_folder"); err != nil {
			slog.Warn("share files: not added", "error", err)
			return nil, errors.New("not all of it could be added")
		}
	case "share_files_remove":
		f.mu.Lock()
		d.items = slices.DeleteFunc(d.items, func(i browserbridge.SharedItem) bool { return i.ID == in.Item })
		f.mu.Unlock()
	case "share_files_cancel":
		f.finish(d)
		return nil, nil
	case "share_files_save":
		f.mu.Lock()
		items := slices.Clone(d.items)
		f.mu.Unlock()
		for i := range items {
			if err := items[i].Allow(d.origins, in.Any); err != nil {
				return nil, err
			}
		}
		if err := f.tabs().ShareFiles(d.tab, items); err != nil {
			slog.Warn("share files: not saved", "error", err)
			return nil, err
		}
		f.finish(d)
		return nil, nil
	}
	return f.state(ctx, d)
}

// add lets the user choose. What can be shared is added also when something else can't.
func (f *fileShare) add(ctx context.Context, d *fileDraft, folder bool) error {
	type choice struct {
		paths []string
		err   error
	}
	chosen := make(chan choice, 1)
	f.pick(folder, func(paths []string, err error) { chosen <- choice{paths, err} })
	var c choice
	select {
	case c = <-chosen:
	case <-ctx.Done():
		return ctx.Err()
	}
	err := c.err
	for _, path := range c.paths {
		i, e := browserbridge.NewSharedItem(path, folder)
		if e != nil {
			err = errors.Join(err, e)
			continue
		}
		f.mu.Lock()
		if at := slices.IndexFunc(d.items, i.Same); at >= 0 {
			d.items[at] = i // it may have changed since
		} else {
			d.items = append(d.items, i)
		}
		f.mu.Unlock()
	}
	return err
}

func (f *fileShare) serve() (*loopback.Server, error) {
	return loopback.StartApproval(loopback.ApprovalPage(f.app.web, shareFilesPage), f.invoke, shareFilesCommands...)
}

func (f *fileShare) showWindow(front bool) error {
	if f.window != nil {
		f.window.Send(shareFilesChanged, nil)
		if front {
			f.window.Show()
		}
		return nil
	}
	server, err := f.serve()
	if err != nil {
		return err
	}
	var window *webview.Window
	gone := false
	window, err = f.openWindow(webview.Options{Title: shareFilesTitle, Page: server.Bootstrap(), HourCycle: f.app.cycle,
		Width: shareFilesWidth, Height: shareFilesHeight, MinWidth: shareFilesMinWidth, MinHeight: shareFilesMinHeight,
		Closed: func() {
			gone = true
			server.Close()
			// Only the user closes the window that is still ours: see closeWindow.
			if window != nil && f.window == window {
				f.window, f.server = nil, nil
				f.closed()
			}
		}})
	if err != nil {
		server.Close()
		return err
	}
	if gone { // already: nothing would ever close it again
		return errors.New("the window closed while it opened")
	}
	f.window, f.server = window, server
	f.window.Show() // in front of the browser
	return nil
}

func (f *fileShare) closeWindow() {
	// It goes a moment later. What comes until then gets a window of its own.
	w := f.window
	f.window, f.server = nil, nil
	if w != nil {
		w.Close()
	}
}

func (f *fileShare) fitWindow(height int) {
	f.main(func() {
		if f.window != nil {
			f.window.Resize(shareFilesWidth, height)
		}
	})
}

func (f *fileShare) end() {
	if f.server != nil {
		f.server.Close()
	}
	f.server, f.window = nil, nil
}
