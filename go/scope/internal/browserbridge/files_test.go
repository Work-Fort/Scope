// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"crypto/sha256"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/browserv1"
)

const vendor, supplier = "https://vendor.example", "https://supplier.example"

func listFiles(cursor string) *Request {
	return &Request{Action: &browserv1.BrowserBridgeRequest_ListApprovedFiles{ListApprovedFiles: &browserv1.BrowserListApprovedFilesAction{Cursor: cursor}}}
}

func uploadAll(ref string, ids ...string) *Request {
	return &Request{Action: &browserv1.BrowserBridgeRequest_UploadApprovedFile{
		UploadApprovedFile: &browserv1.BrowserUploadApprovedFileAction{ElementRef: ref, FileIds: ids}}}
}

// put writes files, by their path in dir with slashes.
func put(t *testing.T, dir string, files map[string]string) {
	t.Helper()
	for name, content := range files {
		path := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

func shareItem(t *testing.T, path string, folder, anyOrigin bool, origins ...string) SharedItem {
	t.Helper()
	i, err := NewSharedItem(path, folder)
	if err == nil {
		err = i.Allow(origins, anyOrigin)
	}
	if err != nil {
		t.Fatal(err)
	}
	return i
}

// all follows the cursors to the last page. It gives the IDs by path, and the paths in order.
func all(t *testing.T, l *Listing, limit int) (ids map[string]string, paths []string, pages int) {
	t.Helper()
	ids = map[string]string{}
	for cursor := ""; ; {
		r, err := l.Page(t.Context(), "r", cursor, limit)
		if err != nil {
			t.Fatal(err)
		}
		if n := browserv1.Size(r); n > limit {
			t.Fatalf("a page has %d bytes, more than %d", n, limit)
		}
		pages++
		for _, f := range r.GetApprovedFiles().GetFiles() {
			ids[f.GetRelativePath()] = f.GetFileId()
			paths = append(paths, f.GetRelativePath())
		}
		if cursor = r.GetApprovedFiles().GetNextCursor(); cursor == "" {
			return ids, paths, pages
		}
	}
}

func TestBrowserListApprovedFilesNoHostPathsOrSymlinkEscape(t *testing.T) {
	// A name of its own: the last part of TempDir is "001", which a random hex file ID can contain.
	root := t.TempDir()
	home := filepath.Join(root, "host-root-xyz")
	outside, folder := filepath.Join(home, "private"), filepath.Join(home, "Invoices 2026")
	put(t, outside, map[string]string{"secret.txt": "secret", "deep/key.txt": "key"})
	put(t, folder, map[string]string{"March/1042.pdf": "a", "March/old/1.pdf": "bb", "empty.txt": "", "z.txt": "z"})
	put(t, home, map[string]string{"logo.png": "logo"})
	for link, to := range map[string]string{"file": filepath.Join(outside, "secret.txt"), "dir": outside, "up": "..", "loop": ".",
		"inside": "z.txt", "March/rel": "../../private/secret.txt"} {
		if err := os.Symlink(to, filepath.Join(folder, link)); err != nil {
			t.Skip("no links here:", err)
		}
	}
	want := []string{"logo.png", "Invoices 2026/March/1042.pdf", "Invoices 2026/March/old/1.pdf", "Invoices 2026/empty.txt", "Invoices 2026/z.txt"}
	if runtime.GOOS != "windows" {
		put(t, folder, map[string]string{"\\\\server\\x": "", "~a\nb": ""})
		want = []string{want[0], want[1], want[2], "Invoices 2026/__server_x", want[3], want[4], "Invoices 2026/~a_b"}
		// In the order of their names on the disk.
		slices.SortFunc(want[1:], func(a, b string) int {
			name := strings.NewReplacer("__server_x", "\\\\server\\x", "~a_b", "~a\nb")
			return compare(name.Replace(a), name.Replace(b))
		})
	}

	var s FileSet
	s.Set([]SharedItem{shareItem(t, filepath.Join(home, "logo.png"), false, false, vendor), shareItem(t, folder, true, false, vendor)})
	l := NewListing(&s, 7)
	ids, paths, _ := all(t, l, MaxResponseBytes)
	if !slices.Equal(paths, want) {
		t.Errorf("listed %q, want %q", paths, want)
	}
	r, err := l.Page(t.Context(), "r", "", MaxResponseBytes)
	if err != nil {
		t.Fatal(err)
	}
	b, err := browserv1.MarshalJSON(r)
	if err != nil {
		t.Fatal(err)
	}
	for _, hidden := range []string{root, home, filepath.Base(home), "private", "secret", "key.txt", "..", ":"} {
		if hidden != ":" && strings.Contains(string(b), hidden) {
			t.Errorf("%q is in %s", hidden, b)
		}
	}

	open := func(id string) (string, error) {
		c, err := s.Open(id, vendor)
		if err != nil {
			return "", err
		}
		defer c.Close()
		got, err := io.ReadAll(c)
		return string(got), err
	}
	refused := func(what, id string) {
		t.Helper()
		if got, err := open(id); CodeOf(err) != CodeFileNotApproved {
			t.Errorf("%s: opened %q, %v", what, got, err)
		}
		if path, err := s.Path(id, vendor); CodeOf(err) != CodeFileNotApproved {
			t.Errorf("%s: the path is %q, %v", what, path, err)
		}
	}
	old := ids["Invoices 2026/March/old/1.pdf"]
	if got, err := open(old); got != "bb" || err != nil {
		t.Errorf("%q, %v", got, err)
	}
	if again, _, _ := all(t, NewListing(&s, 8), MaxResponseBytes); again["Invoices 2026/March/old/1.pdf"] != old {
		t.Error("the file has another ID now")
	}

	// The folder is live: what is new in it is shared too.
	put(t, folder, map[string]string{"April/1043.pdf": "new"})
	ids, _, _ = all(t, l, MaxResponseBytes)
	if got, err := open(ids["Invoices 2026/April/1043.pdf"]); got != "new" || err != nil {
		t.Errorf("a new file: %q, %v", got, err)
	}

	folderID := s.Items()[1].ID
	for _, id := range []string{"", folderID, folderID + ".", folderID + "./etc/passwd", folderID + ".z.txt", outside, "Invoices 2026/z.txt", "../private/secret.txt"} {
		refused("guessed "+id, id)
	}

	// Links that take the place of something that was listed lead nowhere.
	swap := func(name, to string) {
		t.Helper()
		if err := os.RemoveAll(filepath.Join(folder, name)); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(to, filepath.Join(folder, name)); err != nil {
			t.Fatal(err)
		}
	}
	put(t, outside, map[string]string{"1042.pdf": "secret"})
	swap("z.txt", filepath.Join(outside, "secret.txt"))
	refused("a link in place of the file", ids["Invoices 2026/z.txt"])
	swap("March", outside)
	refused("a link in place of the subfolder", ids["Invoices 2026/March/1042.pdf"])
	if err := os.Rename(folder, folder+" old"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, folder); err != nil {
		t.Fatal(err)
	}
	refused("a link in place of the folder", ids["Invoices 2026/April/1043.pdf"])
	if _, paths, _ := all(t, l, MaxResponseBytes); !slices.Equal(paths, []string{"logo.png"}) {
		t.Errorf("listed %q", paths)
	}

	s.Set(s.Items()[1:])
	refused("a file that isn't shared any more", ids["logo.png"])
}

func TestBrowserApprovedFilesPagedWithinNegotiatedFrame(t *testing.T) {
	dir := t.TempDir()
	files := map[string]string{}
	for i := range 700 {
		files[fmt.Sprintf("photos/%d/%s-%03d.jpg", i%7, strings.Repeat("n", i%90), i)] = "x"
	}
	put(t, dir, files)
	put(t, dir, map[string]string{"first.txt": "1", "last.txt": "2"})
	var s FileSet
	s.Set([]SharedItem{shareItem(t, filepath.Join(dir, "first.txt"), false, false, vendor), shareItem(t, filepath.Join(dir, "photos"), true, false, vendor),
		shareItem(t, filepath.Join(dir, "last.txt"), false, false, vendor)})
	_, whole, pages := all(t, NewListing(&s, 7), MaxResponseBytes)
	if len(whole) != 702 || pages != 1 || whole[0] != "first.txt" || whole[701] != "last.txt" {
		t.Fatalf("%d files on %d pages", len(whole), pages)
	}
	for _, limit := range []int{400, 4096, 20_000} {
		_, paths, pages := all(t, NewListing(&s, 7), limit)
		if !slices.Equal(paths, whole) || pages < 2 {
			t.Errorf("limit %d: %d files on %d pages, not the same in the same order", limit, len(paths), pages)
		}
	}

	// A page is as full as it can be, and a cursor can be used again after a change.
	l := NewListing(&s, 7)
	page := func(cursor string) *browserv1.BrowserListApprovedFilesResult {
		t.Helper()
		r, err := l.Page(t.Context(), "r", cursor, 4096)
		if err != nil {
			t.Fatal(err)
		}
		return r.GetApprovedFiles()
	}
	one := page("")
	two := page(one.NextCursor)
	fuller := &Response{RequestId: "r", SessionGeneration: 7, Result: &browserv1.BrowserBridgeResponse_ApprovedFiles{ApprovedFiles: &browserv1.BrowserListApprovedFilesResult{
		Files: append(slices.Clone(one.Files), two.Files[0]), NextCursor: one.NextCursor}}}
	if n := browserv1.Size(fuller); n <= 4096 {
		t.Errorf("one more file would fit: %d bytes", n)
	}
	gone := two.Files[0].GetRelativePath()
	if err := os.Remove(filepath.Join(dir, filepath.FromSlash(gone))); err != nil {
		t.Fatal(err)
	}
	if again := page(one.NextCursor); again.Files[0].GetRelativePath() != two.Files[1].GetRelativePath() {
		t.Errorf("after %s is gone: %v", gone, again.Files[0])
	}
	s.Set(s.Items()[2:]) // only last.txt
	if rest := page(one.NextCursor); len(rest.Files) != 1 || rest.Files[0].GetRelativePath() != "last.txt" || rest.NextCursor != "" {
		t.Errorf("after the folder isn't shared any more: %v", rest)
	}

	for _, cursor := range []string{"x", "bc_8_1", "bc_7_999", dir} {
		if _, err := l.Page(t.Context(), "r", cursor, 4096); CodeOf(err) != CodeInvalidRequest {
			t.Errorf("cursor %q: %v", cursor, err)
		}
	}
	if _, err := NewListing(&s, 8).Page(t.Context(), "r", one.NextCursor, 4096); CodeOf(err) != CodeInvalidRequest {
		t.Error("the cursor of another session:", err)
	}
	if _, err := l.Page(t.Context(), "r", "", 20); CodeOf(err) != CodeFrameTooLarge {
		t.Error("a file that doesn't fit:", err)
	}
}

func TestFilesForAnyWebsite(t *testing.T) {
	dir := t.TempDir()
	put(t, dir, map[string]string{"a.txt": "a", "docs/b.txt": "b"})
	var s FileSet
	s.Set([]SharedItem{shareItem(t, filepath.Join(dir, "a.txt"), false, false, vendor), shareItem(t, filepath.Join(dir, "docs"), true, true)})
	ids, _, _ := all(t, NewListing(&s, 7), MaxResponseBytes)
	if s.Items()[1].Origins == nil {
		t.Error("the list of websites is null for the extension, which wants a list")
	}
	for origin, want := range map[string][2]ErrorCode{
		vendor: {0, 0}, supplier: {CodeFileOriginMismatch, 0}, "http://127.0.0.1:8080": {CodeFileOriginMismatch, 0},
		"": {CodeFileOriginMismatch, CodeFileOriginMismatch}, "null": {CodeFileOriginMismatch, CodeFileOriginMismatch},
		"file://": {CodeFileOriginMismatch, CodeFileOriginMismatch}, "chrome://settings": {CodeFileOriginMismatch, CodeFileOriginMismatch},
		"ftp://vendor.example": {CodeFileOriginMismatch, CodeFileOriginMismatch},
	} {
		for i, path := range []string{"a.txt", "docs/b.txt"} {
			c, err := s.Open(ids[path], origin)
			if err == nil {
				c.Close()
			}
			if (err == nil) != (want[i] == 0) || err != nil && CodeOf(err) != want[i] {
				t.Errorf("%s for %q: %v", path, origin, err)
			}
		}
	}
}

func TestAFileThatChangesWhileItIsRead(t *testing.T) {
	dir := t.TempDir()
	put(t, dir, map[string]string{"docs/a.txt": strings.Repeat("a", 100)})
	var s FileSet
	s.Set([]SharedItem{shareItem(t, filepath.Join(dir, "docs"), true, false, vendor)})
	ids, _, _ := all(t, NewListing(&s, 7), MaxResponseBytes)
	c, err := s.Open(ids["docs/a.txt"], vendor)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if _, err := io.ReadFull(c, make([]byte, 50)); err != nil {
		t.Fatal(err)
	}
	put(t, dir, map[string]string{"docs/a.txt": strings.Repeat("b", 101)})
	if _, err := io.ReadAll(c); err == nil {
		t.Error("read a mix of two files")
	}
}

// uploadSite has a field for one file and one for several. It answers with what it got.
func uploadSite(t *testing.T) string {
	t.Helper()
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		if r.Method == http.MethodPost {
			if err := r.ParseMultipartForm(1 << 20); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			fmt.Fprint(w, "<!doctype html><title>Done</title><body>got:")
			for _, field := range []string{"one", "many"} {
				for _, h := range r.MultipartForm.File[field] {
					if h.Filename == "" {
						continue // a browser sends an empty field so
					}
					f, err := h.Open()
					if err != nil {
						t.Error(err)
						return
					}
					content, _ := io.ReadAll(f)
					f.Close()
					fmt.Fprintf(w, " %s=%s:%x", field, html.EscapeString(h.Filename), sha256.Sum256(content))
				}
			}
			fmt.Fprint(w, " end</body>")
			return
		}
		fmt.Fprint(w, `<!doctype html><title>Upload</title><body>the form <form action="/cart" method="post" enctype="multipart/form-data">
			<input type="file" name="one" aria-label="One"><input type="file" name="many" aria-label="Many" multiple>
			<button type="submit" aria-label="Send">Send</button></form></body>`)
	}))
	t.Cleanup(s.Close)
	return s.URL
}

func received(field, name, content string) string {
	return fmt.Sprintf("%s=%s:%x", field, name, sha256.Sum256([]byte(content)))
}

func TestBrowserMultiFileUploadAtomicOriginAndApprovalCheck(t *testing.T) {
	optInBrowsers(t, func(t *testing.T, b bench) {
		site := uploadSite(t)
		dir := t.TempDir()
		put(t, dir, map[string]string{"a.txt": "a", "b.txt": "b", "other.txt": "o"})
		m := b.manager()
		grant := createGrant(t, m, NewGrant{Origins: []string{site}})
		one, two := b.register(m, grant, filepath.Join(dir, "a.txt"), site), b.register(m, grant, filepath.Join(dir, "b.txt"), site)
		other := b.register(m, grant, filepath.Join(dir, "other.txt"), supplier)
		_, u := b.attach(m, grant)
		u.sees("the form")
		many, single := u.ref("Many"), u.ref("One")
		for name, c := range map[string]struct {
			r    *Request
			want ErrorCode
		}{
			"the last isn't approved":  {uploadAll(many, one, two, "bfile_none"), CodeFileNotApproved},
			"the first isn't approved": {uploadAll(many, "bfile_none", one, two), CodeFileNotApproved},
			"the last is for another":  {uploadAll(many, one, other), CodeFileOriginMismatch},
			"the first is for another": {uploadAll(many, other, one), CodeFileOriginMismatch},
			"a field for one":          {uploadAll(single, one, two), CodeInvalidRequest},
			"no field":                 {uploadAll(u.ref("Send"), one, two), CodeInvalidRequest},
			"none":                     {uploadAll(many), CodeInvalidRequest},
			"both kinds": {&Request{Action: &browserv1.BrowserBridgeRequest_UploadApprovedFile{UploadApprovedFile: &browserv1.BrowserUploadApprovedFileAction{
				ElementRef: many, FileId: one, FileIds: []string{two}}}}, CodeInvalidRequest},
		} {
			if e := u.do(c.r, c.want).GetError(); !e.GetNotExecuted() {
				t.Errorf("%s: may have touched the page: %v", name, e)
			}
		}
		u.do(click(u.ref("Send")), 0)
		u.sees("got: end") // not even one of them

		u.goTo(site+"/", 0)
		u.do(uploadAll(u.ref("Many"), one, two), 0)
		u.do(uploadAll(u.ref("One"), two), 0) // one is good for every field
		u.do(click(u.ref("Send")), 0)
		u.sees("got: " + received("one", "b.txt", "b") + " " + received("many", "a.txt", "a") + " " + received("many", "b.txt", "b") + " end")
	})
}

// Both ways to a browser: an agent in the app, with the client itself, and a worker in a VM,
// with the program scope-browser.
func TestEmbeddedAndFlowWorkerUploadApprovedFolder(t *testing.T) {
	optInBrowsers(t, func(t *testing.T, b bench) {
		site := uploadSite(t)
		dir := t.TempDir()
		files := map[string]string{"logo.png": "logo"}
		for i := range 60 {
			files[fmt.Sprintf("photos/%d/%02d.jpg", i%3, i)] = fmt.Sprint("photo ", i)
		}
		put(t, dir, files)
		m := b.manager()
		grant := createGrant(t, m, NewGrant{Origins: []string{site}})
		logo := b.register(m, grant, filepath.Join(dir, "logo.png"), site)
		if _, err := m.RegisterFolder(grant, filepath.Join(dir, "photos"), site); err != nil {
			t.Fatal(err)
		}
		s, u := b.attach(m, grant)
		s.maxFrame = 1024 // several pages
		const last = "photos/2/59.jpg"
		sent := "got: " + received("one", "logo.png", "logo") + " " + received("many", "00.jpg", "photo 0") + " " + received("many", "59.jpg", "photo 59") + " end"

		t.Log("embedded agent")
		u.sees("the form")
		ids, pages := map[string]string{}, 0
		for cursor := ""; ; {
			r := u.do(listFiles(cursor), 0).GetApprovedFiles()
			pages++
			for _, f := range r.GetFiles() {
				ids[f.GetRelativePath()] = f.GetFileId()
			}
			if cursor = r.GetNextCursor(); cursor == "" {
				if n := len(r.GetFiles()); n == 0 || r.GetFiles()[n-1].GetRelativePath() != last {
					t.Errorf("the last page is %v", r)
				}
				break
			}
		}
		if len(ids) != 61 || pages < 3 || ids["logo.png"] != logo {
			t.Fatalf("%d files on %d pages", len(ids), pages)
		}
		u.do(upload(u.ref("One"), logo), 0)
		u.do(uploadAll(u.ref("Many"), ids["photos/0/00.jpg"], ids[last]), 0)
		u.do(click(u.ref("Send")), 0)
		u.sees(sent)
		u.goTo(site+"/", 0)
		u.conn.Close()

		t.Log("Flow worker")
		c := cli{t, listen(t, s)}
		listed := c.run("", "files").Files
		if len(listed) != 61 || listed[0].ID != logo || listed[0].Path != "logo.png" || listed[0].Size != 4 || listed[60].Path != last || listed[60].ID != ids[last] {
			t.Fatalf("%d files: %+v", len(listed), listed)
		}
		c.run("", "upload", "--ref", c.ref("One"), "--file-id", logo)
		c.run("FILE_NOT_APPROVED", "upload", "--ref", c.ref("Many"), "--file-id", ids[last], "--file-id", "bfile_none")
		c.run("INVALID_REQUEST", "upload", "--ref", c.ref("One"), "--file-id", ids[last], "--file-id", logo)
		c.run("", "upload", "--ref", c.ref("Many"), "--file-id", ids["photos/0/00.jpg"], "--file-id", ids[last])
		c.run("", "click", "--ref", c.ref("Send"))
		c.run("", "wait", "--timeout", "10s", "--text", sent)

		// The owner takes one back: its ID is good for nothing, also together with others.
		c.run("", "navigate", "--url", site+"/")
		set := m.files.of(grant)
		set.Set(set.Items()[1:])
		c.run("FILE_NOT_APPROVED", "upload", "--ref", c.ref("One"), "--file-id", logo)
		c.run("FILE_NOT_APPROVED", "upload", "--ref", c.ref("Many"), "--file-id", ids[last], "--file-id", logo)
		if left := c.run("", "files").Files; len(left) != 60 {
			t.Errorf("%d files are left", len(left))
		}
		set.Set(nil)
		c.run("FILE_NOT_APPROVED", "upload", "--ref", c.ref("Many"), "--file-id", ids[last])
		if out := c.run("", "files"); len(out.Files) != 0 || out.Effects != "completed" {
			t.Errorf("%+v", out)
		}
	})
}
