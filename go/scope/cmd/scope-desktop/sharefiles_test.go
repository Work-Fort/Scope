// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/browserbridge"
	"github.com/Work-Fort/Scope/go/scope/internal/nativemessaging"
	"github.com/Work-Fort/Scope/go/scope/internal/wire/browserv1"
)

// shelf is a fileShare without a real window or dialog: picks are what the user chooses next.
type shelf struct {
	*fileShare
	t *testing.T

	mainThread sync.Mutex // whoever has it is the main thread
	state      sync.Mutex
	posted     []func() // for the main thread, in the order they came
	open       bool
	fronts     int
	told       int // of a change, without coming to the front
	picks      []string
	pickErr    error
}

func newShelf(t *testing.T, tabs *sharedTabs) *shelf {
	s := &shelf{t: t}
	with := func(f func()) {
		s.state.Lock()
		defer s.state.Unlock()
		f()
	}
	s.fileShare = &fileShare{tabs: func() *sharedTabs { return tabs }, theme: func(context.Context) string { return "light" },
		// Like webview.Do: later, and in order. Whichever goroutine is first takes the oldest.
		main: func(f func()) {
			with(func() { s.posted = append(s.posted, f) })
			go func() {
				s.mainThread.Lock()
				defer s.mainThread.Unlock()
				var next func()
				with(func() { next, s.posted = s.posted[0], s.posted[1:] })
				next()
			}()
		},
		show: func(front bool) error {
			with(func() {
				if s.open = true; front {
					s.fronts++
				} else {
					s.told++
				}
			})
			return nil
		},
		close: func() { with(func() { s.open = false }) },
		fit:   func(int) {},
		pick: func(_ bool, done func([]string, error)) {
			with(func() { done(s.picks, s.pickErr) })
		}}
	tabs.chooseFiles = s.fileShare.open
	tabs.changed = s.refresh
	return s
}

func (s *shelf) is(open bool, fronts int) {
	s.t.Helper()
	eventually(s.t, "the window is as it should be", func() bool {
		s.state.Lock()
		defer s.state.Unlock()
		return s.open == open && s.fronts == fronts
	})
}

func (s *shelf) call(command, args string) (*sharedFiles, error) {
	got, err := s.invoke(s.t.Context(), command, json.RawMessage(args))
	f, _ := got.(*sharedFiles)
	return f, err
}

func (s *shelf) must(command, args string) *sharedFiles {
	s.t.Helper()
	f, err := s.call(command, args)
	if err != nil {
		s.t.Fatal(command, err)
	}
	return f
}

func (s *shelf) choose(tab, command string, paths ...string) *sharedFiles {
	s.t.Helper()
	s.picks = paths
	return s.must(command, `{"tab":"`+tab+`"}`)
}

func list(cursor string) *browserv1.BrowserBridgeRequest {
	return &browserv1.BrowserBridgeRequest{Action: &browserv1.BrowserBridgeRequest_ListApprovedFiles{ListApprovedFiles: &browserv1.BrowserListApprovedFilesAction{Cursor: cursor}}}
}

// From the click in the extension to the file in the browser.
func TestSharingFilesOverTheBridge(t *testing.T) {
	b := runningApp(t)
	s := newShelf(t, b.tabs)
	x := share(t, b)
	f := newFort(t, b)
	id := f.device(true)
	home := t.TempDir()
	photos := filepath.Join(home, "photos")
	for path, content := range map[string]string{"photos/a/1.txt": "one", "photos/2.txt": "two!", "logo.txt": "logo"} {
		path = filepath.Join(home, filepath.FromSlash(path))
		if err := errors.Join(os.MkdirAll(filepath.Dir(path), 0o700), os.WriteFile(path, []byte(content), 0o600)); err != nil {
			t.Fatal(err)
		}
	}

	// Before any agent is there.
	x.say(&nativemessaging.ShareFiles{ShareID: "s1"})
	s.is(true, 1)
	if got := s.must("share_files_get", ""); got.Tab != id || got.Agent != "" || !slices.Equal(got.Origins, []string{shop}) || got.Any || got.Sharing || len(got.Items) != 0 {
		t.Fatalf("%+v", got)
	}
	s.choose(id, "share_files_add_files", filepath.Join(home, "logo.txt"))
	s.choose(id, "share_files_add_files", filepath.Join(home, "logo.txt")) // once is enough
	s.choose(id, "share_files_add_files")                                  // the user has closed the dialog
	got := s.choose(id, "share_files_add_folder", photos)
	want := []sharedItem{{Name: "logo.txt", Files: 1, Bytes: 4}, {Name: "photos", Folder: true, Files: 2, Bytes: 7}}
	for i := range got.Items {
		got.Items[i].ID = ""
	}
	if !slices.Equal(got.Items, want) {
		t.Errorf("%+v", got.Items)
	}
	if b, _ := json.Marshal(got); strings.Contains(string(b), home) {
		t.Errorf("the page has a path: %s", b)
	}

	// An agent comes while the user chooses, and has nothing yet.
	c, _, start := x.begin(f)
	if len(start.Policy.Files) != 0 {
		t.Fatalf("shared before the user has saved: %+v", start.Policy)
	}
	eventually(t, "the window names the agent", func() bool { return s.must("share_files_get", "").Agent == "Ada" })
	if _, err := s.call("share_files_save", `{"tab":"tab_other","any":true}`); err == nil {
		t.Error("saved for another tab")
	}
	s.must("share_files_save", `{"tab":"`+id+`","any":true}`)
	s.is(false, 1)
	files := hears[*nativemessaging.PolicyChange](x).Policy.Files
	if len(files) != 2 || files[0].Folder || !files[1].Folder || !files[0].AllowAnyOrigin || !slices.Equal(files[1].Origins, []string{shop}) {
		t.Fatalf("%+v", files)
	}

	// The extension says when, and the app what is in the list.
	page := func(cursor string) *browserv1.BrowserBridgeResponse {
		t.Helper()
		answer := do(c, "list"+cursor+t.Name(), list(cursor))
		r := hears[*nativemessaging.Request](x)
		x.answer(r.BrowserRequest, &browserv1.BrowserBridgeResponse{Result: &browserv1.BrowserBridgeResponse_ApprovedFiles{
			ApprovedFiles: &browserv1.BrowserListApprovedFilesResult{NextCursor: r.GetListApprovedFiles().GetCursor()}}})
		a := within(t, answer, "answer")
		if a.err != nil {
			t.Fatal(a.err)
		}
		return a.Response
	}
	ids := map[string]string{}
	for _, k := range page("").GetApprovedFiles().GetFiles() {
		ids[k.GetRelativePath()] = k.GetFileId()
	}
	if len(ids) != 3 || !strings.HasPrefix(ids["photos/a/1.txt"], files[1].FileID+".") || ids["logo.txt"] != files[0].FileID {
		t.Fatalf("%+v", ids)
	}
	if e := page("bc_made_up").GetError(); e.GetCode() != browserbridge.CodeInvalidRequest || !e.GetNotExecuted() {
		t.Errorf("a cursor that nobody made: %v", e)
	}

	// Two files for one field.
	two := []string{ids["photos/a/1.txt"], ids["logo.txt"]}
	answer := do(c, "up", &browserv1.BrowserBridgeRequest{Action: &browserv1.BrowserBridgeRequest_UploadApprovedFile{
		UploadApprovedFile: &browserv1.BrowserUploadApprovedFileAction{ElementRef: "e1", FileIds: two}}})
	r := hears[*nativemessaging.Request](x)
	for i, content := range []string{"one", "logo"} {
		x.say(&nativemessaging.FileRequest{TransferID: two[i][:20], RequestID: r.GetRequestId(), SessionGeneration: start.SessionGeneration, FileID: two[i], Origin: pay})
		if k := hears[*nativemessaging.FileChunk](x); string(k.Data) != content || strings.Contains(k.Name, "/") || !strings.HasPrefix(k.MIMEType, "text/plain") {
			t.Fatalf("%+v", k)
		}
	}
	x.answer(r.BrowserRequest, ok)
	if a := within(t, answer, "answer"); a.err != nil || a.Response.GetActionOk() == nil {
		t.Fatalf("%+v", a)
	}

	// Again: what is shared is there, and saving nothing ends it.
	x.say(&nativemessaging.ShareFiles{ShareID: "s1"})
	s.is(true, 2)
	got = s.must("share_files_get", "")
	if !got.Sharing || !got.Any || len(got.Items) != 2 || got.Items[1].ID != files[1].FileID {
		t.Fatalf("%+v", got)
	}
	for _, i := range got.Items {
		s.must("share_files_remove", `{"tab":"`+id+`","item":"`+i.ID+`"}`)
	}
	s.must("share_files_cancel", `{"tab":"`+id+`"}`)
	s.is(false, 2)
	if n := len(page("").GetApprovedFiles().GetFiles()); n != 3 {
		t.Errorf("a cancelled change left %d files", n)
	}
	x.say(&nativemessaging.ShareFiles{ShareID: "s1"})
	s.is(true, 3)
	for _, i := range s.must("share_files_get", "").Items {
		s.must("share_files_remove", `{"tab":"`+id+`","item":"`+i.ID+`"}`)
	}
	s.must("share_files_save", `{"tab":"`+id+`","any":false}`)
	if p := hears[*nativemessaging.PolicyChange](x).Policy; len(p.Files) != 0 {
		t.Fatalf("%+v", p)
	}
	if n := len(page("").GetApprovedFiles().GetFiles()); n != 0 {
		t.Errorf("%d files are still listed", n)
	}

	// The window goes with the share.
	x.say(&nativemessaging.ShareFiles{ShareID: "s1"})
	s.is(true, 4)
	x.ends(uint64(start.SessionGeneration), browserbridge.CodeCancelled, nativemessaging.UserStopped)
	s.is(false, 4)
	if _, err := s.call("share_files_add_files", `{"tab":"`+id+`"}`); err == nil {
		t.Error("added to a tab that isn't shared any more")
	}
}

func TestShareFilesWindow(t *testing.T) {
	tabs := newSharedTabs(filepath.Join(t.TempDir(), "generation"), func(string) string { return "" })
	s := newShelf(t, tabs)
	x := &extension{tabs: tabs}
	x.bridge = nativemessaging.NewBridge(nil, nil, x, x)
	x.Shared(nativemessaging.Share{ShareID: "s1", TargetOrigin: shop})
	id := x.shared().id
	s.fileShare.open("tab_none")
	x.ShareFiles("s1")
	x.ShareFiles("s1") // comes to the front, with what is chosen so far
	s.is(true, 2)

	path := filepath.Join(t.TempDir(), "a.txt")
	if err := os.WriteFile(path, []byte("a"), 0o600); err != nil {
		t.Fatal(err)
	}
	// What can be shared is there also when something else can't.
	s.picks = []string{path + "x", path, filepath.Dir(path)}
	if _, err := s.call("share_files_add_files", `{"tab":"`+id+`"}`); err == nil || strings.Contains(err.Error(), path) {
		t.Error(err)
	}
	if got := s.must("share_files_get", ""); len(got.Items) != 1 || got.Items[0].Name != "a.txt" {
		t.Errorf("%+v", got)
	}
	for _, args := range []string{`{"tab":"` + id + `","path":"/etc/passwd"}`, `{}`, `null`, ``} {
		if _, err := s.call("share_files_add_files", args); err == nil {
			t.Errorf("took %s", args)
		}
	}
	x.ShareFiles("s1")
	s.is(true, 3)
	if got := s.must("share_files_get", ""); len(got.Items) != 1 {
		t.Errorf("lost what was chosen: %+v", got)
	}
	s.closed() // the window's own button
	if got := s.must("share_files_get", ""); got != nil {
		t.Errorf("still there: %+v", got)
	}
	if n := len(x.shared().files.Items()); n != 0 {
		t.Errorf("%d files are shared, and nobody saved", n)
	}
}

// The main page runs the interfaces of the fort's services: none of them may share a file.
func TestMainPageCantShareFiles(t *testing.T) {
	a := parts(t)
	can := a.host.Bootstrap().Capabilities
	for _, c := range shareFilesCommands {
		if _, err := a.answer(t.Context(), c, json.RawMessage(`{"tab":"x"}`)); err == nil || slices.Contains(can, c) {
			t.Errorf("the main page may call %s", c)
		}
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("%s could be given to the main page", c)
				}
			}()
			a.route([]string{c}, a.answer)
		}()
	}
	for _, c := range can {
		if strings.HasPrefix(c, "share_files") {
			t.Error("the main page has", c)
		}
		if _, err := a.fileShare.invoke(t.Context(), c, nil); err == nil {
			t.Errorf("the window may call %s", c)
		}
	}
}
