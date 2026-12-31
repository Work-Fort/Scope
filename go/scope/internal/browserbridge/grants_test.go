// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/browserv1"
)

func TestOriginOf(t *testing.T) {
	for in, want := range map[string]string{
		"https://Vendor.Example/cart?x=1#y": "https://vendor.example",
		"https://vendor.example:443":        "https://vendor.example",
		"http://vendor.example:80/":         "http://vendor.example",
		"https://vendor.example:8443/":      "https://vendor.example:8443",
		"http://[::1]:80/":                  "http://[::1]",
		"file:///etc/passwd":                "",
		"javascript:alert(1)":               "",
		"data:text/html,x":                  "",
		"about:blank":                       "",
		"://":                               "",
		"":                                  "",
		"null":                              "",
		"https://":                          "",
		"https://bücher.example/":           "",
		"https://user:pw@vendor.example/":   "",
		"blob:https://vendor.example/1":     "",
	} {
		if got := originOrNone(in); got != want {
			t.Errorf("%q is %q, want %q", in, got, want)
		}
	}
}

func TestGrantTerms(t *testing.T) {
	ctx, now := t.Context(), time.Date(2026, 12, 30, 0, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	file := GrantFile{filepath.Join(t.TempDir(), "sub", "browser-grants.json")}
	open := func() *Grants {
		g, err := OpenGrants(ctx, file, clock)
		if err != nil {
			t.Fatal(err)
		}
		return g
	}
	g := open()
	create := func(control, ordering Policy) string {
		grant, err := g.Create(ctx, NewGrant{Origins: []string{"https://vendor.example/quote"}, Control: control, Ordering: ordering})
		if err != nil {
			t.Fatal(err)
		}
		return grant.ID
	}
	century := UntilTime(now.AddDate(100, 0, 0))
	usual := create(Policy{}, Policy{})
	if _, err := os.Stat(file.Path); !errors.Is(err, os.ErrNotExist) {
		t.Error("a grant for this session was stored:", err)
	}
	forever, long, mixed := create(UntilRevoked(), Policy{}), create(century, UntilRevoked()), create(ThisSession(), century)

	if grant, _ := g.Get(usual); grant.Control != ThisSession() || grant.Ordering != (Policy{}) || !g.controls(usual) || g.orders(usual) {
		t.Errorf("the default is %+v", grant)
	}
	if g.orders(forever) || !g.orders(long) || !g.orders(mixed) {
		t.Error("control and ordering depend on each other")
	}
	if st, err := os.Stat(file.Path); err != nil || st.Mode().Perm() != 0o600 {
		t.Error("the file is not private:", st, err)
	}

	g = open() // after a restart
	if _, err := g.Get(usual); !errors.Is(err, ErrNoGrant) {
		t.Error("a grant for this session outlived it:", err)
	}
	if !g.controls(forever) || !g.controls(long) || g.controls(mixed) || !g.orders(mixed) {
		t.Error("the standing grants changed:", g.List())
	}
	now = now.AddDate(100, 0, 0)
	if !g.controls(forever) || g.controls(long) || !g.orders(long) {
		t.Error("after 100 years:", g.List())
	}
	if err := g.attach(long); !errors.Is(err, ErrExpired) {
		t.Error("an expired grant opened a browser:", err)
	}

	// The end of a session leaves the standing part alone.
	if err := g.SetOrdering(ctx, forever, ThisSession()); err != nil {
		t.Fatal(err)
	}
	g.endSession(forever)
	if !g.controls(forever) || g.orders(forever) {
		t.Error("after the session:", g.List())
	}
	if err := g.revoke(ctx, forever); err != nil {
		t.Fatal(err)
	}
	if _, err := open().Get(forever); !errors.Is(err, ErrNoGrant) {
		t.Error("a revoked grant came back:", err)
	}
}

type brokenStorage struct{ memory }

func (*brokenStorage) Save(context.Context, []Grant) error { return errors.New("disk full") }

func TestGrantsThatCannotBeSaved(t *testing.T) {
	old := Grant{ID: "bgr_1", Origins: []string{"https://vendor.example"}, Control: UntilRevoked()}
	g, err := OpenGrants(t.Context(), &brokenStorage{memory{[]Grant{old}}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := g.ApproveOrigin(t.Context(), old.ID, "https://other.example", false); err == nil || g.allowsOrigin(old.ID, "https://other.example") {
		t.Error("an origin that was not saved is approved:", err)
	}
	if err := g.revoke(t.Context(), old.ID); err == nil || g.controls(old.ID) {
		t.Error("a grant is still there after Revoke:", err)
	}
	for _, damaged := range []Grant{
		{ID: "", Origins: old.Origins, Control: UntilRevoked()},
		{ID: "a", Origins: []string{"file:///"}, Control: UntilRevoked()},
		{ID: "a", Origins: old.Origins, Control: Policy{Term: "always"}},
		{ID: "a", Origins: old.Origins, Control: Policy{Term: TermUntil}},
	} {
		if _, err := OpenGrants(t.Context(), &memory{[]Grant{damaged}}, nil); err == nil {
			t.Errorf("%+v was loaded", damaged)
		}
	}
}

func TestGrantsOfAnOlderVersionGetNumbers(t *testing.T) {
	grant := func(id string, number int) Grant {
		return Grant{ID: id, Number: number, Origins: []string{"https://vendor.example"}, Control: UntilRevoked()}
	}
	saved := &memory{[]Grant{grant("bgr_c", 0), grant("bgr_a", 0), grant("bgr_b", 1)}}
	for range 2 { // also when nothing was saved in between
		g, err := OpenGrants(t.Context(), saved, nil)
		if err != nil {
			t.Fatal(err)
		}
		for id, want := range map[string]int{"bgr_a": 2, "bgr_b": 1, "bgr_c": 3} {
			if got, err := g.Get(id); err != nil || got.Number != want {
				t.Errorf("%s has the number %d, want %d (%v)", id, got.Number, want, err)
			}
		}
	}
}

func TestApprovedFiles(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "gerber.zip")
	if err := os.WriteFile(path, []byte("PK"), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "link.zip")
	if err := os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	var f files
	id, err := f.register("g", link, false, []string{"https://vendor.example/upload"})
	if err != nil {
		t.Fatal(err)
	}
	real, _ := filepath.EvalSymlinks(path)
	if got, err := f.resolve("g", id, "https://vendor.example"); err != nil || got != real {
		t.Errorf("%q, %v", got, err)
	}
	for name, tc := range map[string][3]string{
		"other origin": {"g", id, "https://other.example"}, "no origin": {"g", id, ""}, "other grant": {"h", id, "https://vendor.example"},
		"raw path": {"g", path, "https://vendor.example"}, "no ID": {"g", "", "https://vendor.example"},
	} {
		want := CodeFileNotApproved
		if tc[0] == "g" && tc[1] == id {
			want = CodeFileOriginMismatch
		}
		if got, err := f.resolve(tc[0], tc[1], tc[2]); CodeOf(err) != want || got != "" {
			t.Errorf("%s: %q, %v", name, got, err)
		}
	}
	for _, bad := range []struct {
		path    string
		origins []string
	}{{dir, []string{"https://vendor.example"}}, {path, nil}, {path + "x", []string{"https://vendor.example"}}, {path, []string{"file:///"}}} {
		if _, err := f.register("g", bad.path, false, bad.origins); err == nil {
			t.Errorf("registered %+v", bad)
		}
	}
	if err := os.WriteFile(path, []byte("another"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := f.resolve("g", id, "https://vendor.example"); CodeOf(err) != CodeFileNotApproved {
		t.Error("a changed file is still approved:", err)
	}
	set := f.of("g")
	f.forget("g")
	if f.sets["g"] != nil || len(set.Items()) != 0 {
		t.Error("still there:", f.sets)
	}
}

func TestOutline(t *testing.T) {
	text := func(s string) *axValue { return &axValue{Value: s} }
	page, pay, ad := document{frame: "T", loader: "1"}, document{frame: "pay", loader: "2", parent: "T"}, "ad"
	outlineOf := func(nodes []axNode) *browserv1.BrowserSnapshot {
		o := &outline{tab: &tab{refs: map[string]node{}, refOf: map[node]string{}}, out: &browserv1.BrowserSnapshot{},
			docs: map[string]document{"T": page, "pay": pay}, owners: map[int64]string{5: "pay", 7: ad}, passwords: map[int64]bool{8: true},
			trees: map[string][]axNode{"T": nodes, "pay": {{NodeID: "1", Role: text("textbox"), Name: text("Card"), BackendDOMNodeID: 20}}}}
		o.add("T", "")
		return o.out
	}
	nodes := []axNode{
		{NodeID: "1", Role: text("RootWebArea"), Name: text("Quote"), ChildIDs: []string{"2", "5", "6", "7", "8"}, BackendDOMNodeID: 1},
		{NodeID: "2", ParentID: "1", Ignored: true, ChildIDs: []string{"3"}, BackendDOMNodeID: 2},
		{NodeID: "3", ParentID: "2", Role: text("button"), Name: text("Order"), ChildIDs: []string{"4"}, BackendDOMNodeID: 3},
		{NodeID: "4", ParentID: "3", Role: text("StaticText"), Name: text("Order"), BackendDOMNodeID: 4},
		{NodeID: "5", ParentID: "1", Role: text("Iframe"), Name: text("Pay"), ChildIDs: []string{"9"}, BackendDOMNodeID: 5},
		{NodeID: "6", ParentID: "1", Role: text("StaticText"), Name: text("Total"), ChildIDs: []string{"1"}, BackendDOMNodeID: 6},
		{NodeID: "7", ParentID: "1", Role: text("Iframe"), Name: text("Ad"), ChildIDs: []string{"10"}, BackendDOMNodeID: 7},
		{NodeID: "8", ParentID: "1", Role: text("textbox"), Name: text("PIN"), Value: text("••••"), ChildIDs: []string{"11"}, BackendDOMNodeID: 8},
		{NodeID: "9", ParentID: "5", Role: text("button"), Name: text("inside, from the wrong tree"), BackendDOMNodeID: 9},
		{NodeID: "10", ParentID: "7", Role: text("button"), Name: text("inside an ad"), BackendDOMNodeID: 10},
		{NodeID: "11", ParentID: "8", Role: text("StaticText"), Name: text("••••"), BackendDOMNodeID: 11},
	}
	nodes[7].Properties = append(nodes[7].Properties, struct {
		Name  string
		Value axValue
	}{"required", axValue{true}}, struct {
		Name  string
		Value axValue
	}{"disabled", axValue{false}})
	want := &browserv1.BrowserSnapshot{Title: "Quote", Nodes: []*browserv1.BrowserSnapshotNode{
		{Role: "RootWebArea", Name: "Quote"}, {ElementRef: "e1", Role: "button", Name: "Order"}, {ElementRef: "e2", Role: "Iframe", Name: "Pay"},
		{ElementRef: "e3", ParentRef: "e2", Role: "textbox", Name: "Card"}, {Role: "StaticText", Name: "Total"},
		{ElementRef: "e4", Role: "textbox", Name: "PIN", States: []string{"required"}}}}
	if out := outlineOf(nodes); !browserv1.Equal(out, want) {
		t.Errorf("got  %v\nwant %v", out, want)
	}
	for size, name := range map[int]string{maxNodes: "x", 0: strings.Repeat("€", maxNodeText)} {
		var many []axNode
		for i := range maxNodes + 1 {
			many = append(many, axNode{NodeID: fmt.Sprint(i), Role: text("button"), Name: text(name)})
		}
		out := outlineOf(many)
		if !out.Truncated || size != 0 && len(out.Nodes) != size || browserv1.Size(out) > maxSnapshotBytes {
			t.Errorf("%d nodes and %d bytes, truncated %v", len(out.Nodes), browserv1.Size(out), out.Truncated)
		}
	}
}
