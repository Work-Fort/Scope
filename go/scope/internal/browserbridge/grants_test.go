// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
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
	if _, err := g.attach(ctx, long); !errors.Is(err, ErrExpired) {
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
	id, err := f.register("g", link, []string{"https://vendor.example/upload"})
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
		if got, err := f.resolve(tc[0], tc[1], tc[2]); CodeOf(err) != CodeFileNotApproved || got != "" {
			t.Errorf("%s: %q, %v", name, got, err)
		}
	}
	for _, bad := range []struct {
		path    string
		origins []string
	}{{dir, []string{"https://vendor.example"}}, {path, nil}, {path + "x", []string{"https://vendor.example"}}, {path, []string{"file:///"}}} {
		if _, err := f.register("g", bad.path, bad.origins); err == nil {
			t.Errorf("registered %+v", bad)
		}
	}
	if err := os.WriteFile(path, []byte("another"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := f.resolve("g", id, "https://vendor.example"); CodeOf(err) != CodeFileNotApproved {
		t.Error("a changed file is still approved:", err)
	}
	f.forget("g")
	if len(f.byID) != 0 {
		t.Error("still there:", f.byID)
	}
}

func TestOutline(t *testing.T) {
	text := func(s string) *axValue { return &axValue{Value: s} }
	out, refs := outline([]axNode{
		{NodeID: "1", Role: text("RootWebArea"), Name: text("Quote"), ChildIDs: []string{"2", "5", "6"}, BackendDOMNodeID: 1},
		{NodeID: "2", ParentID: "1", Ignored: true, ChildIDs: []string{"3"}, BackendDOMNodeID: 2},
		{NodeID: "3", ParentID: "2", Role: text("button"), Name: text("Order"), ChildIDs: []string{"4"}, BackendDOMNodeID: 3},
		{NodeID: "4", ParentID: "3", Role: text("StaticText"), Name: text("Order"), BackendDOMNodeID: 4},
		{NodeID: "5", ParentID: "1", Role: text("Iframe"), Name: text("Pay"), BackendDOMNodeID: 5},
		{NodeID: "6", ParentID: "1", Role: text("StaticText"), Name: text("Total"), ChildIDs: []string{"1"}, BackendDOMNodeID: 6},
	}, 7)
	want := []SnapshotNode{{Role: "RootWebArea", Name: "Quote"}, {Role: "button", Name: "Order", Depth: 1, Ref: "s7e1"}, {Role: "Iframe", Name: "Pay", Depth: 1},
		{Role: "StaticText", Name: "Total", Depth: 1}}
	if !slices.Equal(out.Nodes, want) || len(refs) != 1 || refs["s7e1"] != 3 || out.Title != "Quote" || out.Truncated {
		t.Errorf("%+v, refs %v", out, refs)
	}
	many := []axNode{}
	for range maxNodes + 1 {
		many = append(many, axNode{NodeID: newID(""), Role: text("button"), Name: text("x")})
	}
	if out, _ := outline(many, 1); len(out.Nodes) != maxNodes || !out.Truncated {
		t.Errorf("%d nodes, truncated %v", len(out.Nodes), out.Truncated)
	}
}
