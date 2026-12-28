// SPDX-License-Identifier: Apache-2.0

package downloads

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func ptr[T any](v T) *T { return &v }

func num(p *uint64) uint64 {
	if p == nil {
		return 0
	}
	return *p
}

func TestFileName(t *testing.T) {
	for _, c := range []struct{ disposition, given, want string }{
		{"attachment; filename=a.png", "b.png", "a.png"},
		{`attachment; filename="a; \"b\".png"`, "", "a; _b_.png"},
		{"attachment; filename=\"x.png\"; filename*=UTF-8''caf%C3%A9%20%281%29.png", "", "café (1).png"},
		{"attachment; filename=\"x.png\"; filename*=UTF-8''%ff", "", "x.png"},
		{"attachment; filename*=UTF-8''100%.txt", "", "100%.txt"},
		{"attachment", "", "download"},
		{"", "", "download"},
		{"", "report.pdf", "report.pdf"},
		{"attachment; filename=\"..\"", "../b.txt", "b.txt"},
		{"attachment; filename=\"\xff.png\"", "", "download"},
		// Names can't leave the folder or hide.
		{`attachment; filename="../../.bashrc"`, "", "bashrc"},
		{"attachment; filename*=UTF-8''..%2F..%2Fetc%2Fpasswd", "", "passwd"},
		{"attachment; filename*=UTF-8''C%3A%5Cx%5Cy.exe", "", "y.exe"},
		{"", "a\x00\n\x1b\u0085b.txt", "ab.txt"},
		{"", "photo\u202egnp.exe", "photognp.exe"},
		{"", "a.txt. . ", "a.txt"},
		{"", "a.txt:stream", "a.txt_stream"},
		{"", "CON", "_CON"}, {"", "nul.txt", "_nul.txt"}, {"", "Com1 .tar.gz", "_Com1 .tar.gz"}, {"", "lpt².x", "_lpt².x"},
		{"", "console.txt", "console.txt"}, {"", "com10", "com10"},
		{"", "a.txt.workfort.part", "a.txt"}, {"", ".workfort.part", "workfort.part"},
	} {
		if got := fileName(c.disposition, c.given); got != c.want {
			t.Errorf("%q, %q: %q, want %q", c.disposition, c.given, got, c.want)
		}
	}
	if long := fileName("", strings.Repeat("é", 300)+".jpeg"); len(long) > maxName || !strings.HasSuffix(long, "é.jpeg") {
		t.Errorf("long name: %q", long)
	}
	if long := fileName("", "a."+strings.Repeat("é", 300)); len(long) > maxName || len(long) == 0 {
		t.Errorf("long extension: %q", long)
	}
}

func TestThrottle(t *testing.T) {
	t0 := time.Now()
	type step struct {
		bytes uint64
		ms    int
		want  bool
	}
	for name, c := range map[string]struct {
		total *uint64
		steps []step
	}{
		"by percent":   {ptr[uint64](1000), []step{{0, 0, true}, {500, 100, false}, {5, 600, false}, {10, 600, true}, {900, 900, false}, {900, 1100, true}}},
		"unknown size": {nil, []step{{1, 0, true}, {1, 1000, false}, {2, 1000, true}}},
		"large file":   {ptr[uint64](10_000_000), []step{{1, 0, true}, {2, 1900, false}, {1, 2000, false}, {2, 2000, true}}},
	} {
		var th throttle
		for i, s := range c.steps {
			if got := th.due(progress{s.bytes, c.total, nil}, t0.Add(time.Duration(s.ms)*time.Millisecond)); got != s.want {
				t.Errorf("%s, step %d: %v", name, i, got)
			}
		}
	}
}

func TestSpeed(t *testing.T) {
	t0 := time.Now()
	at := func(ms int) time.Time { return t0.Add(time.Duration(ms) * time.Millisecond) }
	var s speedMeter
	s.record(64_000, t0)
	s.record(128_000, at(100))
	if s.perSecond() != nil {
		t.Error("known before a sample is complete")
	}
	s.record(1_064_000, at(500))
	if v := num(s.perSecond()); v != 2_000_000 {
		t.Error(v)
	}

	s, b := speedMeter{}, uint64(0)
	s.record(0, t0)
	for i := 1; i <= 10; i++ {
		b += 1_000_000
		s.record(b, at(i*1000))
	}
	if v := num(s.perSecond()); v != 1_000_000 {
		t.Error(v)
	}
	b += 10_000_000
	s.record(b, at(11_000))
	if v := num(s.perSecond()); v <= 1_000_000 || v >= 5_000_000 {
		t.Error("a burst moves it part of the way:", v)
	}
	for i := 12; i <= 40; i++ {
		b += 4_000_000
		s.record(b, at(i*1000))
	}
	if v := num(s.perSecond()); v < 3_990_000 || v > 4_010_000 {
		t.Error("a lasting change wins:", v)
	}

	if !s.reset() || s.reset() || s.perSecond() != nil {
		t.Error("reset")
	}
	s.record(100, at(61_000))
	s.record(1_000_100, at(62_000))
	if v := num(s.perSecond()); v != 1_000_000 {
		t.Error("the pause counted:", v)
	}
	s = speedMeter{}
	s.record(5, t0)
	s.record(5, at(1000))
	if s.perSecond() != nil {
		t.Error("0 B/s is not a speed")
	}
}

func TestPercentAndDelay(t *testing.T) {
	for _, c := range []struct {
		done  uint64
		total *uint64
		want  int
	}{{0, ptr[uint64](10), 0}, {142, ptr[uint64](424), 33}, {20, ptr[uint64](10), 100}, {5, ptr[uint64](0), -1}, {5, nil, -1}} {
		if got := (progress{c.done, c.total, nil}).percent(); got != c.want {
			t.Errorf("%v: %d", c, got)
		}
	}
	for n, ms := range map[int]int64{1: 500, 2: 1000, 3: 2000, 4: 4000, 5: 8000, 6: 8000, 100: 8000} {
		if got := DefaultRetry.delay(n).Milliseconds(); got != ms {
			t.Errorf("retry %d: %d", n, got)
		}
	}
}

func TestReasons(t *testing.T) {
	for _, c := range []struct {
		err       saveError
		reason    string
		retryable bool
	}{
		{saveError{kind: refused, status: 401}, "Link expired", false},
		{saveError{kind: refused, status: 403}, "Link expired", false},
		{saveError{kind: refused, status: 410}, "Link expired", false},
		{saveError{kind: refused, status: 404}, "File not found", false},
		{saveError{kind: refused, status: 416}, "Server error 416", false},
		{saveError{kind: refused, status: 429}, "Server error 429", true},
		{saveError{kind: failed}, "Network error", true},
		{saveError{kind: storage}, "Could not save the file", true},
		{saveError{kind: cancelled}, "Cancelled", false},
	} {
		if c.err.reason() != c.reason || c.err.retryable() != c.retryable {
			t.Errorf("%+v: %q %v", c.err, c.err.reason(), c.err.retryable())
		}
	}
}

func TestResumeHeaders(t *testing.T) {
	h := http.Header{"Etag": {`W/"weak"`}}
	if v := validator(h); v != "" {
		t.Error("weak tags are not allowed in If-Range:", v)
	}
	h.Set("Last-Modified", "Wed, 21 Oct 2026 07:28:00 GMT")
	if v := validator(h); v != "Wed, 21 Oct 2026 07:28:00 GMT" {
		t.Error(v)
	}
	h.Set("ETag", `"strong"`)
	if v := validator(h); v != `"strong"` {
		t.Error(v)
	}
	h.Set("Content-Range", "bytes 40-99/100")
	part := &http.Response{StatusCode: 206, Header: h}
	if start, ok := rangeStart(h); !ok || start != 40 || num(fullLength(part)) != 100 {
		t.Error("Content-Range")
	}
	h.Set("Content-Range", "bytes 40-99/*")
	if fullLength(part) != nil {
		t.Error("unknown size")
	}
}

func names(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	out := []string{}
	for _, e := range entries {
		out = append(out, e.Name())
	}
	return out
}

func TestSweepTakesOnlyOurStaleParts(t *testing.T) {
	dir, old := t.TempDir(), time.Now().Add(-2*time.Hour)
	write := func(name string, at time.Time) {
		p := filepath.Join(dir, name)
		if err := errors.Join(os.WriteFile(p, nil, 0o600), os.Chtimes(p, at, at)); err != nil {
			t.Fatal(err)
		}
	}
	for _, n := range []string{"a.apk" + partSuffix, "b (1).png" + partSuffix, "movie.mkv.part", "x.crdownload", "keep.png", "workfort.part"} {
		write(n, old)
	}
	write("now.png"+partSuffix, time.Now())
	os.Mkdir(filepath.Join(dir, "dir"+partSuffix), 0o700)
	if n := sweep(dir, time.Hour); n != 2 {
		t.Error("swept", n)
	}
	want := []string{"dir" + partSuffix, "keep.png", "movie.mkv.part", "now.png" + partSuffix, "workfort.part", "x.crdownload"}
	if got := names(t, dir); !slices.Equal(got, want) {
		t.Error(got)
	}
	if sweep(dir, 0) != 1 || sweep(filepath.Join(dir, "missing"), time.Hour) != 0 {
		t.Error("the rest")
	}
}

// The final name never replaces a file, with and without hard links.
func TestPublishKeepsExistingFiles(t *testing.T) {
	defer func(f func(string, string) error) { link = f }(link)
	for name, l := range map[string]func(string, string) error{
		"links":    os.Link,
		"no links": func(string, string) error { return errors.ErrUnsupported },
	} {
		link = l
		dir := t.TempDir()
		os.WriteFile(filepath.Join(dir, "a.ogg"), []byte("theirs"), 0o600)
		for _, want := range []string{"a (1).ogg", "a (2).ogg"} {
			f, err := createUnique(dir, "a.ogg", partSuffix)
			if err != nil || filepath.Base(f.Name()) != "a.ogg"+partSuffix {
				t.Fatal(name, err)
			}
			f.WriteString(want)
			f.Close()
			got, err := publish(f.Name(), dir, "a.ogg")
			b, _ := os.ReadFile(got)
			if err != nil || filepath.Base(got) != want || string(b) != want {
				t.Errorf("%s: %s %q %v", name, got, b, err)
			}
		}
		if b, _ := os.ReadFile(filepath.Join(dir, "a.ogg")); string(b) != "theirs" || len(names(t, dir)) != 3 {
			t.Errorf("%s: %q %v", name, b, names(t, dir))
		}
	}
}

func TestTaskbarSumsUp(t *testing.T) {
	run := func(done uint64, total *uint64) Download {
		return Download{State: Running, Downloaded: done, Total: total}
	}
	n := ptr[uint64]
	ended := Download{State: Finished, Downloaded: 50, Total: n(100)}
	for i, c := range []struct {
		in   []Download
		want Taskbar
	}{
		{nil, Taskbar{}},
		{[]Download{run(33, n(100))}, Taskbar{Visible: true, Percent: 33}},
		{[]Download{run(100, n(100)), run(0, n(300))}, Taskbar{Visible: true, Percent: 25}},
		{[]Download{run(50, n(100)), run(5, nil)}, Taskbar{Visible: true, Indeterminate: true}},
		{[]Download{run(0, n(0))}, Taskbar{Visible: true}},
		{[]Download{run(1<<63, n(1<<63)), run(9, n(5))}, Taskbar{Visible: true, Percent: 100}},
		{[]Download{ended}, Taskbar{}},
		{[]Download{ended, run(1, n(10))}, Taskbar{Visible: true, Percent: 10}},
	} {
		if got := taskbarOf(c.in); got != c.want {
			t.Errorf("%d: %+v", i, got)
		}
	}
}

// listed is a list of downloads that never ran.
func listed(n uint64) *Downloads {
	d := New(Options{Taskbar: func(Taskbar) {}})
	for id := uint64(1); id <= n; id++ {
		d.items = append(d.items, &item{Download: Download{ID: id, State: Running}, cancel: func() {}})
	}
	return d
}

func TestListForgetsTheOldestEnded(t *testing.T) {
	d := listed(maxRecent + 3)
	for id := uint64(2); id <= maxRecent+3; id++ {
		d.end(id, "/d/a.txt", nil)
	}
	l := d.List().Downloads
	if len(l) != maxRecent+1 || l[0].ID != maxRecent+3 || l[maxRecent-1].ID != 4 || l[maxRecent].ID != 1 {
		t.Errorf("%+v", l)
	}
}

func TestPlainJSON(t *testing.T) {
	d := listed(1)
	d.revision = 1
	b, _ := json.Marshal(d.List())
	want := `{"revision":1,"downloads":[{"id":1,"name":null,"state":"running","downloaded":0,"total":null,` +
		`"bytes_per_sec":null,"path":null,"reason":null,"retryable":false}]}`
	if string(b) != want {
		t.Errorf("%s", b)
	}
	if b, _ := json.Marshal(listed(0).List()); string(b) != `{"revision":0,"downloads":[]}` {
		t.Errorf("empty: %s", b)
	}
}
