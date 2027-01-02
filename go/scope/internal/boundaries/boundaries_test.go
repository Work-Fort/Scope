// SPDX-License-Identifier: Apache-2.0

// Package boundaries checks which package may import which.
package boundaries

import (
	"fmt"
	"go/parser"
	"go/token"
	"io/fs"
	"maps"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
)

const module = "github.com/Work-Fort/Scope/go/scope"

var (
	// wiring chooses the providers behind the ports: the commands, the apps' entry
	// point, the web server as a module of another program, and the certificate renewal,
	// which joins the hardware key, its windows and the sign-in for the desktop command.
	wiring = []string{"cmd", "internal/carenewal", "internal/native", "pkg/embed"}
	// adapters are the providers. Only wiring imports them.
	adapters = []string{"internal/browserbridge", "internal/deviced", "internal/discovery", "internal/notify", "internal/oidc", "internal/passport", "internal/printerbridge", "internal/proxy", "internal/serialbridge", "internal/shellbridge", "internal/store",
		"internal/desktop", "internal/devicebridge", "internal/downloads", "internal/hardwarekey", "internal/local", "internal/nativemessaging", "internal/providersignin", "internal/sudoapproval", "internal/sudoapprover", "internal/thiscomputer"}
	// parts are the desktop's adapters. They get what they need as options, so one
	// that approves or lends can be read by itself: none knows another.
	parts = []string{"internal/browserbridge", "internal/desktop", "internal/devicebridge", "internal/downloads", "internal/hardwarekey", "internal/local", "internal/nativemessaging", "internal/printerbridge", "internal/providersignin", "internal/serialbridge", "internal/shellbridge", "internal/sudoapproval", "internal/thiscomputer"}
	// core must not reach an adapter or its tools, not even through another package.
	core = []string{"internal/account", "internal/clock", "internal/domain", "internal/host", "internal/server", "internal/webview"}
	// tools of the adapters: outgoing connections and the Proto messages.
	tools = []string{"internal/netx", "internal/wire"}
	// fixtures are for tests only.
	fixtures = []string{"internal/testfort", "internal/webview/webviewtest", "internal/local/stack/stacktest", "internal/desktop/internal/fakebus",
		"internal/hardwarekey/screen/screentest", "internal/store/storetest"}

	proto     = []string{"github.com/Work-Fort/Proto", "google.golang.org/protobuf", "github.com/golang/protobuf"}
	drivers   = []string{"github.com/Work-Fort/Replicator"}
	databases = []string{"database/sql", "github.com/jackc/pgx", "github.com/mattn/go-sqlite3", "modernc.org/sqlite"}
)

// within: pkg is one of the roots or below one.
func within(pkg string, roots []string) bool {
	return slices.ContainsFunc(roots, func(r string) bool { return pkg == r || strings.HasPrefix(pkg, r+"/") })
}

// root is the one of roots that pkg is in, or pkg.
func root(pkg string, roots []string) string {
	for _, r := range roots {
		if within(pkg, []string{r}) {
			return r
		}
	}
	return pkg
}

// file is a source file by its path in the module, with what it imports. Packages
// of this module go by their directory.
type file struct {
	path    string
	imports []string
}

func (f file) test() bool { return strings.HasSuffix(f.path, "_test.go") }

// violations lists every import that goes around a port. Tests may choose
// providers too, as each is an entry point of its own; the rules for Proto,
// databases and the domain hold for them as well.
func violations(files []file) (out []string) {
	graph := map[string]map[string]bool{} // without tests
	for _, f := range files {
		pkg := path.Dir(f.path)
		report := func(imported, why string) { out = append(out, fmt.Sprintf("%s imports %s: %s", f.path, imported, why)) }
		for _, i := range f.imports {
			first, _, _ := strings.Cut(i, "/")
			ours := within(i, []string{"cmd", "internal", "pkg"}) && i != "internal"
			if within(pkg, []string{"internal/domain"}) {
				switch {
				case ours && !within(i, []string{"internal/domain"}), strings.Contains(first, "."), i == "C":
					report(i, "the domain uses the standard library only")
				case within(i, []string{"net/http", "database/sql"}):
					report(i, "the domain knows no HTTP and no database")
				}
			}
			if within(i, proto) && !within(pkg, []string{"internal/wire"}) {
				report(i, "only internal/wire knows Proto")
			}
			if within(i, drivers) && !within(pkg, []string{"internal/printerbridge"}) {
				report(i, "only internal/printerbridge drives printers")
			}
			if within(i, databases) && !within(pkg, []string{"internal/store"}) {
				report(i, "only internal/store knows databases")
			}
			if f.test() {
				continue
			}
			if ours {
				if graph[pkg] == nil {
					graph[pkg] = map[string]bool{}
				}
				graph[pkg][i] = true
			}
			if within(i, adapters) && !within(pkg, wiring) && !within(pkg, []string{root(i, adapters)}) {
				report(i, "only wiring ("+strings.Join(wiring, ", ")+") chooses an adapter")
			}
			if within(i, tools) && !within(pkg, slices.Concat(adapters, tools, wiring)) {
				report(i, "only adapters use it")
			}
			if within(i, wiring) && !within(pkg, []string{"cmd"}) {
				report(i, "nothing depends on wiring")
			}
			if within(pkg, parts) && within(i, []string{"internal/host", "internal/server", "internal/loopback", "internal/webview", "internal/account"}) {
				report(i, "the desktop's parts get it as an option")
			}
			if within(i, fixtures) && !within(pkg, fixtures) {
				report(i, "it is for tests")
			}
		}
	}
	// A package in between doesn't make it right.
	for _, start := range slices.Sorted(maps.Keys(graph)) {
		if !within(start, core) {
			continue
		}
		seen := map[string]bool{start: true}
		var walk func(pkg string, chain []string)
		walk = func(pkg string, chain []string) {
			for _, next := range slices.Sorted(maps.Keys(graph[pkg])) {
				if seen[next] {
					continue
				}
				seen[next] = true
				to := append(slices.Clone(chain), next)
				if within(next, slices.Concat(adapters, tools, wiring)) {
					out = append(out, fmt.Sprintf("%s reaches %s around the ports: %s", start, next, strings.Join(to, " -> ")))
					continue
				}
				walk(next, to)
			}
		}
		walk(start, []string{start})
	}
	return out
}

// sources reads the imports of every Go file, whatever its build tags.
func sources(t *testing.T, root string) (files []file) {
	t.Helper()
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() && d.Name() == "testdata" {
			return fs.SkipDir
		}
		if d.IsDir() || !strings.HasSuffix(p, ".go") {
			return nil
		}
		parsed, err := parser.ParseFile(token.NewFileSet(), p, nil, parser.ImportsOnly)
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(root, p)
		if err != nil {
			return err
		}
		f := file{path: filepath.ToSlash(rel)}
		for _, i := range parsed.Imports {
			name, err := strconv.Unquote(i.Path.Value)
			if err != nil {
				return err
			}
			f.imports = append(f.imports, strings.TrimPrefix(name, module+"/"))
		}
		files = append(files, f)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return files
}

func TestNothingGoesAroundThePorts(t *testing.T) {
	const root = "../.."
	// Else the imports of this module would not be recognised.
	mod, err := os.ReadFile(filepath.Join(root, "go.mod"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(string(mod), "module "+module+"\n") {
		t.Fatalf("go.mod names another module than %s", module)
	}
	files := sources(t, root)
	// A rule about a package that was renamed would hold for nothing.
	for _, pkg := range slices.Concat(wiring, adapters, core, tools, fixtures) {
		if !slices.ContainsFunc(files, func(f file) bool { return !f.test() && within(path.Dir(f.path), []string{pkg}) }) {
			t.Errorf("%s is named in the rules but has no code", pkg)
		}
	}
	for _, v := range violations(files) {
		t.Error(v)
	}
}

// TestTheRulesBite: each rule finds what it is for, and lets the rest be.
func TestTheRulesBite(t *testing.T) {
	for _, x := range []struct {
		path, imported string
		bad            bool
	}{
		{"internal/domain/a.go", "time", false},
		{"internal/domain/a.go", "net/http", true},
		{"internal/domain/a.go", "database/sql", true},
		{"internal/domain/a.go", "github.com/gorilla/websocket", true},
		{"internal/domain/a_test.go", "golang.org/x/sync/singleflight", true},
		{"internal/domain/a.go", "internal/config", true},
		{"internal/wire/a.go", "google.golang.org/protobuf/proto", false},
		{"internal/oidc/a.go", "google.golang.org/protobuf/proto", true},
		{"internal/server/a_test.go", "github.com/Work-Fort/Proto/wire", true},
		{"internal/store/a_android.go", "modernc.org/sqlite", false},
		{"cmd/scope-server/main.go", "github.com/jackc/pgx/v5", true},
		{"internal/host/a.go", "database/sql", true},
		{"cmd/scope-server/main.go", "internal/store", false},
		{"internal/native/a.go", "internal/oidc", false},
		{"internal/host/a.go", "internal/store", true},
		{"internal/host/a_test.go", "internal/store", false},
		{"internal/server/a.go", "internal/discovery", true},
		{"internal/server/a.go", "internal/proxy", true},
		{"internal/server/a.go", "internal/notify", true},
		{"internal/server/a.go", "internal/passport", true},
		{"internal/server/a.go", "internal/netx", true},
		{"internal/server/a.go", "internal/wire", true},
		{"internal/server/a.go", "internal/httpx", false},
		{"internal/account/a.go", "internal/oidc", true},
		{"internal/oidc/a.go", "internal/netx", false},
		{"internal/notify/a.go", "internal/store", true},
		{"internal/config/a.go", "internal/store", true},
		{"internal/host/a.go", "internal/native", true},
		{"pkg/embed/a.go", "internal/store", false},
		{"pkg/embed/a.go", "database/sql", true},
		{"pkg/embed/a.go", "internal/testfort", true},
		{"cmd/scope-server/main.go", "pkg/embed", false},
		{"internal/server/a.go", "pkg/embed", true},
		{"internal/host/a.go", "internal/testfort", true},
		{"cmd/scope-desktop/a.go", "internal/sudoapproval", false},
		{"internal/host/a.go", "internal/sudoapproval", true},
		{"internal/webview/a.go", "internal/sudoapproval", true},
		{"internal/downloads/a.go", "internal/sudoapproval", true},
		{"internal/sudoapproval/a.go", "internal/loopback", true},
		{"internal/hardwarekey/screen/a.go", "internal/webview", true},
		{"internal/server/a.go", "internal/hardwarekey", true},
		{"internal/host/a.go", "internal/nativemessaging", true},
		{"internal/nativemessaging/a.go", "internal/loopback", true},
		{"internal/nativemessaging/a.go", "internal/wire", false},
		{"internal/nativemessaging/a.go", "internal/desktop", true},
		{"internal/nativemessaging/a.go", "internal/browserbridge", true},
		{"internal/devicebridge/a.go", "internal/browserbridge", true},
		{"cmd/scope-desktop/a.go", "internal/browserbridge", false},
		{"cmd/scope-desktop/a.go", "internal/printerbridge", false},
		{"cmd/scope-desktop/a.go", "github.com/Work-Fort/Replicator/pkg/driver/cc2", true},
		{"internal/printerbridge/a.go", "github.com/Work-Fort/Replicator/pkg/driver/cc2", false},
		{"internal/printerbridge/a.go", "internal/local/stack", true},
		{"internal/host/a.go", "internal/printerbridge", true},
		{"cmd/scope-desktop/a.go", "internal/nativemessaging", false},
		{"internal/hardwarekey/screen/a.go", "internal/hardwarekey/screen/screentest", true},
		{"internal/local/apps/a.go", "internal/local/stack", false},
		{"internal/local/apps/a.go", "internal/wire", false},
		{"internal/local/apps/a.go", "google.golang.org/protobuf/proto", true},
	} {
		if got := violations([]file{{x.path, []string{x.imported}}}); (len(got) > 0) != x.bad {
			t.Errorf("%s importing %s: %q", x.path, x.imported, got)
		}
	}
	got := violations([]file{
		{"internal/server/a.go", []string{"internal/between"}},
		{"internal/between/a.go", []string{"internal/store"}},
	})
	if want := "internal/server reaches internal/store around the ports: internal/server -> internal/between -> internal/store"; !slices.Contains(got, want) {
		t.Errorf("through another package: %q", got)
	}
}
