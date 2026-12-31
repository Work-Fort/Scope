// SPDX-License-Identifier: Apache-2.0

// Package downloads saves files the user clicks in the desktop app. Each goes from
// the signed address of the storage straight to the Downloads folder: no byte
// passes the loopback server, the page or a WorkFort service, and the storage gets
// no token or cookie. The address is on https, or on plain http if the fort itself is.
//
// Running and recently ended downloads are kept in memory. Every change sends the
// whole list as Event; its revision lets the shell drop a list that is older than
// the one it has. The page names a download by its id only, never by a path.
package downloads

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	// Event carries a Snapshot to the shell whenever a download changes.
	Event = "workfort://media-download"

	// maxRecent is how many ended downloads stay in the list.
	maxRecent = 16
	// stalePartAge: unfinished files not written to for this long are leftovers. The
	// folder may be shared with another user session's WorkFort.
	stalePartAge = time.Hour
	// maxPath is the longest attachment path taken from the page.
	maxPath = 16 << 10
)

// Commands are what the page may call.
var Commands = []string{
	"start_media_download",
	"list_media_downloads",
	"cancel_media_download",
	"retry_media_download",
	"dismiss_media_download",
	"reveal_media_download",
}

// Options are what the package needs from the app. Link is required.
type Options struct {
	// Link finds the signed address for an attachment's page-relative path. It
	// is asked again for every resumed connection.
	Link func(ctx context.Context, path string) (string, error)
	// PlainHTTP says whether the attachment at that path belongs to a fort that is on
	// plain http itself: then its storage may be, too. nil: https only.
	PlainHTTP func(ctx context.Context, path string) bool
	// Transport reaches the storage; it decides which certificates are trusted. nil:
	// http.DefaultTransport.
	Transport http.RoundTripper
	// Emit sends an event to the page. Calls come one at a time, in order.
	Emit func(event string, detail any)
	// Announce shows a system notification at the end of a download.
	Announce func(title, body string)
	// Taskbar shows the progress outside of the window. nil: on Linux the launcher
	// entry, elsewhere nothing.
	Taskbar func(Taskbar)
	// Dir is the folder for the files. nil: the user's Downloads folder.
	Dir func() (string, error)
	// Reveal selects a file in the file manager. nil: the system's.
	Reveal func(ctx context.Context, path string) error
	// Retry is DefaultRetry if zero.
	Retry Retry
}

// State of a download.
type State string

const (
	Running   State = "running"
	Finished  State = "finished"
	Failed    State = "failed"
	Cancelled State = "cancelled"
)

// Download is one download as the shell sees it.
type Download struct {
	ID uint64 `json:"id"`
	// Name is unknown until the server answered.
	Name       *string `json:"name"`
	State      State   `json:"state"`
	Downloaded uint64  `json:"downloaded"`
	Total      *uint64 `json:"total"`
	// BytesPerSec is nil while not measured yet, reconnecting or stalled.
	BytesPerSec *uint64 `json:"bytes_per_sec"`
	// Path is where the file was saved, once finished.
	Path *string `json:"path"`
	// Reason is why it failed.
	Reason    *string `json:"reason"`
	Retryable bool    `json:"retryable"`
}

// Snapshot is the downloads, newest first.
type Snapshot struct {
	// Revision goes up with every change.
	Revision  uint64     `json:"revision"`
	Downloads []Download `json:"downloads"`
}

// source is what a download is started from, again for a retry.
type source struct{ path, filename string }

type item struct {
	Download
	source source
	cancel context.CancelFunc
}

// Downloads is the app's downloads.
type Downloads struct {
	opts  Options
	swept sync.Once
	stop  func() // ends the launcher entry's connection

	mu       sync.Mutex
	revision uint64
	lastID   uint64
	items    []*item  // oldest first
	ended    []uint64 // in the order they ended
	closed   bool
	running  sync.WaitGroup

	// publishing is held while publishing, so that lists and progress arrive in order.
	publishing sync.Mutex
	taskbar    Taskbar
}

// New needs no start. Close ends it.
func New(opts Options) *Downloads {
	d := &Downloads{opts: opts, stop: func() {}}
	if d.opts.Emit == nil {
		d.opts.Emit = func(string, any) {}
	}
	if d.opts.Announce == nil {
		d.opts.Announce = func(string, string) {}
	}
	if d.opts.Taskbar == nil {
		d.opts.Taskbar, d.stop = systemTaskbar()
	}
	if d.opts.Dir == nil {
		d.opts.Dir = downloadDir
	}
	if d.opts.Reveal == nil {
		d.opts.Reveal = reveal
	}
	if d.opts.Retry == (Retry{}) {
		d.opts.Retry = DefaultRetry
	}
	return d
}

// Close cancels the running downloads and waits until their unfinished files are
// gone.
func (d *Downloads) Close() {
	d.mu.Lock()
	first := !d.closed
	d.closed = true
	for _, it := range d.items {
		it.cancel()
	}
	d.mu.Unlock()
	d.running.Wait()
	if first {
		d.stop()
	}
}

// Invoke runs one of Commands for the page.
func (d *Downloads) Invoke(ctx context.Context, command string, args json.RawMessage) (any, error) {
	if command == "list_media_downloads" {
		return d.List(), nil
	}
	if command == "start_media_download" {
		var in struct {
			URL      string  `json:"url"`
			Filename *string `json:"filename"`
		}
		if json.Unmarshal(args, &in) != nil {
			return nil, errors.New("invalid arguments")
		}
		name := ""
		if in.Filename != nil {
			name = *in.Filename
		}
		return d.Start(in.URL, name)
	}
	if !slices.Contains(Commands, command) {
		return nil, fmt.Errorf("unknown command %q", command)
	}
	var in struct {
		ID *uint64 `json:"id"`
	}
	if json.Unmarshal(args, &in) != nil || in.ID == nil {
		return nil, errors.New("invalid arguments")
	}
	switch command {
	case "cancel_media_download":
		return d.Cancel(*in.ID), nil
	case "retry_media_download":
		return d.Retry(*in.ID), nil
	case "dismiss_media_download":
		return d.Dismiss(*in.ID), nil
	default:
		return nil, d.Reveal(ctx, *in.ID)
	}
}

// Start saves the attachment behind a page-relative path in the background and
// returns the download's id. filename is used when the server names none.
func (d *Downloads) Start(path, filename string) (uint64, error) {
	path, _, _ = strings.Cut(path, "#")
	if !strings.HasPrefix(path, "/forts/") || len(path) > maxPath {
		return 0, errors.New("This file can’t be downloaded")
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.closed {
		return 0, errors.New("WorkFort is closing")
	}
	return d.add(source{path, filename}), nil
}

// add lists and starts a download. The caller holds mu.
func (d *Downloads) add(src source) uint64 {
	// Not the command's context: the download outlives it.
	ctx, cancel := context.WithCancel(context.Background())
	d.lastID++
	d.revision++
	it := &item{Download: Download{ID: d.lastID, State: Running}, source: src, cancel: cancel}
	d.items = append(d.items, it)
	d.running.Go(func() {
		defer cancel()
		d.run(ctx, it.ID, src)
	})
	return it.ID
}

func (d *Downloads) run(ctx context.Context, id uint64, src source) {
	d.publish()
	path, serr := d.save(ctx, id, src)
	if serr != nil && serr.kind != cancelled {
		slog.Warn("media download failed", "reason", serr.Error())
	}
	name := d.end(id, path, serr)
	d.publish()
	switch {
	case serr == nil:
		d.opts.Announce("Download finished", path)
	case serr.kind == cancelled:
	case name != nil:
		d.opts.Announce("Download failed", *name+": "+serr.reason())
	default:
		d.opts.Announce("Download failed", serr.reason())
	}
}

func (d *Downloads) save(ctx context.Context, id uint64, src source) (string, *saveError) {
	dir, err := d.opts.Dir()
	if err != nil || !filepath.IsAbs(dir) {
		return "", &saveError{kind: storage, text: "no folder for downloads"}
	}
	// Before the first download rather than at startup: macOS asks the user for
	// permission when an app opens the Downloads folder.
	d.swept.Do(func() {
		if n := sweep(dir, stalePartAge); n > 0 {
			slog.Info("removed unfinished downloads", "count", n)
		}
	})
	t := &transfer{
		transport: d.opts.Transport, link: d.opts.Link, plainHTTP: d.opts.PlainHTTP,
		path: src.path, filename: src.filename, dir: dir, retry: d.opts.Retry,
		named: func(name string) { d.change(id, func(v *Download) { v.Name = &name }) },
		progress: func(p progress) {
			d.change(id, func(v *Download) { v.Downloaded, v.Total, v.BytesPerSec = p.downloaded, p.total, p.speed })
		},
	}
	return t.run(ctx)
}

// find returns the listed download or nil. The caller holds mu.
func (d *Downloads) find(id uint64) *item {
	if i := slices.IndexFunc(d.items, func(it *item) bool { return it.ID == id }); i >= 0 {
		return d.items[i]
	}
	return nil
}

// change edits a download and tells the shell. f replaces pointers and never writes
// through them: snapshots share them.
func (d *Downloads) change(id uint64, f func(*Download)) {
	d.mu.Lock()
	it := d.find(id)
	if it != nil {
		f(&it.Download)
		d.revision++
	}
	d.mu.Unlock()
	if it != nil {
		d.publish()
	}
}

// end notes how a download ended, drops the oldest ended ones and returns the name.
func (d *Downloads) end(id uint64, path string, serr *saveError) (name *string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	it := d.find(id)
	if it == nil {
		return nil
	}
	d.revision++
	it.BytesPerSec = nil
	switch {
	case serr == nil:
		// A taken name got a number: show the one on disk.
		base := filepath.Base(path)
		it.State, it.Name, it.Path = Finished, &base, &path
	case serr.kind == cancelled:
		it.State = Cancelled
	default:
		reason := serr.reason()
		it.State, it.Reason, it.Retryable = Failed, &reason, serr.retryable()
	}
	d.ended = append(d.ended, id)
	for len(d.ended) > maxRecent {
		d.remove(d.ended[0])
	}
	return it.Name
}

// remove takes a download off the list. The caller holds mu.
func (d *Downloads) remove(id uint64) {
	d.items = slices.DeleteFunc(d.items, func(it *item) bool { return it.ID == id })
	d.ended = slices.DeleteFunc(d.ended, func(e uint64) bool { return e == id })
}

// publish sends the current list to the shell and its progress to the taskbar.
func (d *Downloads) publish() {
	d.publishing.Lock()
	defer d.publishing.Unlock()
	s := d.List()
	d.opts.Emit(Event, s)
	if t := taskbarOf(s.Downloads); t != d.taskbar {
		d.taskbar = t
		d.opts.Taskbar(t)
	}
}

// List is the running and recent downloads, for a shell that (re)loads.
func (d *Downloads) List() Snapshot {
	d.mu.Lock()
	defer d.mu.Unlock()
	s := Snapshot{d.revision, make([]Download, 0, len(d.items))}
	for _, it := range slices.Backward(d.items) {
		s.Downloads = append(s.Downloads, it.Download)
	}
	return s
}

// Cancel stops a running download; false if it is not running.
func (d *Downloads) Cancel(id uint64) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	it := d.find(id)
	if it == nil || it.State != Running {
		return false
	}
	it.cancel()
	return true
}

// Retry starts a failed download again, as a new one in place of the failed one;
// false if it can't be.
func (d *Downloads) Retry(id uint64) bool {
	d.mu.Lock()
	it := d.find(id)
	ok := it != nil && it.State == Failed && it.Retryable && !d.closed
	if ok {
		d.remove(id)
		d.add(it.source)
	}
	d.mu.Unlock()
	return ok
}

// Dismiss takes an ended download off the list; false if it is running or unknown.
func (d *Downloads) Dismiss(id uint64) bool {
	d.mu.Lock()
	it := d.find(id)
	ok := it != nil && it.State != Running
	if ok {
		d.remove(id)
		d.revision++
	}
	d.mu.Unlock()
	if ok {
		d.publish()
	}
	return ok
}

// Reveal shows a finished download in the file manager.
func (d *Downloads) Reveal(ctx context.Context, id uint64) error {
	d.mu.Lock()
	var path *string
	if it := d.find(id); it != nil {
		path = it.Path
	}
	d.mu.Unlock()
	if path == nil {
		return errors.New("This download has no saved file")
	}
	if _, err := os.Stat(*path); err != nil {
		return errors.New("The file was moved or deleted")
	}
	if err := d.opts.Reveal(ctx, *path); err != nil {
		slog.Warn("failed to show a download in its folder", "error", err)
		return errors.New("Could not open the folder")
	}
	return nil
}
