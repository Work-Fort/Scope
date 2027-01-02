// SPDX-License-Identifier: Apache-2.0

package boundaries

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"maps"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
)

// In WorkFort Cloud the web server runs inside another program, and nothing of it may
// write to the host's disk: its state is in Postgres. TestCloudModeZeroHostDisk in
// pkg/embed runs it that way; these rules also hold for code that it doesn't reach.

var (
	// diskless is at least what pkg/embed is made of. Whatever else it comes to import
	// is checked too.
	diskless = []string{"pkg/embed", "internal/server", "internal/proxy", "internal/oidc", "internal/passport", "internal/discovery", "internal/notify", "internal/store", "internal/webdist"}
	// hostOnly are for a user's own machine. internal/deviced has no code yet.
	hostOnly = []string{"internal/desktop", "internal/local", "internal/deviced", "internal/sudoapprover"}
	// osReads is all that they may use of the package os: a list of what writes would
	// miss the next function.
	osReads = []string{"DirFS", "ErrNotExist", "Getenv", "LookupEnv", "Open", "ReadDir", "ReadFile", "Stat"}
	// diskPackages write files, or call the system or other programs directly.
	diskPackages = []string{"io/ioutil", "os/exec", "syscall", "golang.org/x/sys"}
	// formMethods of a request put large uploads into temporary files.
	formMethods = []string{"FormFile", "FormValue", "ParseMultipartForm", "PostFormValue", "ReadForm"}
)

// openSQLite is the one function that may: it opens the database of a self-hosted fort
// when that is a file.
func openSQLite(pkg string, d ast.Decl) bool {
	f, ok := d.(*ast.FuncDecl)
	return ok && pkg == "internal/store" && f.Recv == nil && f.Name.Name == "openSQLite"
}

// diskUse lists what in a file could write to the disk.
func diskUse(pkg string, fset *token.FileSet, f *ast.File) (out []string) {
	report := func(n ast.Node, what string) {
		at := fset.Position(n.Pos())
		out = append(out, fmt.Sprintf("%s/%s:%d: %s", pkg, filepath.Base(at.Filename), at.Line, what))
	}
	osName := ""
	for _, i := range f.Imports {
		name, err := strconv.Unquote(i.Path.Value)
		if err != nil {
			report(i, err.Error())
			continue
		}
		ours := strings.TrimPrefix(name, module+"/")
		switch {
		case within(ours, hostOnly):
			report(i, "imports "+ours+", which is for a user's own machine")
		case within(name, diskPackages):
			report(i, "imports "+name)
		case name == "os" && i.Name == nil:
			osName = "os"
		case name == "os" && i.Name.Name == ".":
			report(i, "imports os without a name")
		case name == "os":
			osName = i.Name.Name
		}
	}
	for _, d := range f.Decls {
		if openSQLite(pkg, d) {
			continue
		}
		ast.Inspect(d, func(n ast.Node) bool {
			s, ok := n.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			if x, ok := s.X.(*ast.Ident); ok && osName != "" && x.Name == osName && !slices.Contains(osReads, s.Sel.Name) {
				report(s, "os."+s.Sel.Name+" is not among the reads that are allowed")
			}
			if slices.Contains(formMethods, s.Sel.Name) {
				report(s, s.Sel.Name+" puts large uploads into temporary files")
			}
			return true
		})
	}
	return out
}

func TestCloudModeNeverWritesToDisk(t *testing.T) {
	const root = "../.."
	byPackage := map[string][]file{}
	for _, f := range sources(t, root) {
		if !f.test() {
			byPackage[path.Dir(f.path)] = append(byPackage[path.Dir(f.path)], f)
		}
	}
	checked := map[string]bool{}
	for todo := slices.Clone(diskless); len(todo) > 0; todo = todo[1:] {
		pkg := todo[0]
		if checked[pkg] || within(pkg, hostOnly) { // the import is reported
			continue
		}
		checked[pkg] = true
		if len(byPackage[pkg]) == 0 {
			t.Errorf("%s is named in the rules but has no code", pkg)
		}
		for _, f := range byPackage[pkg] {
			fset := token.NewFileSet()
			parsed, err := parser.ParseFile(fset, filepath.Join(root, f.path), nil, parser.SkipObjectResolution)
			if err != nil {
				t.Fatal(err)
			}
			for _, use := range diskUse(pkg, fset, parsed) {
				t.Error(use)
			}
			for _, i := range f.imports {
				if within(i, []string{"cmd", "internal", "pkg"}) {
					todo = append(todo, i)
				}
			}
		}
	}
	t.Logf("checked %s", strings.Join(slices.Sorted(maps.Keys(checked)), ", "))
}

// TestTheDiskRulesBite: each rule finds what it is for, and lets the rest be.
func TestTheDiskRulesBite(t *testing.T) {
	const server, store = "internal/server", "internal/store"
	type example struct {
		pkg, imports, code string
		bad                bool
	}
	examples := []example{
		{server, `"os"`, `func f() { os.Getenv("X"); os.ReadFile("x") }`, false},
		{server, `"io/fs"`, `func f() { fs.ReadFile(nil, "x") }`, false},
		{server, `disk "os"`, `func f() { disk.Create("x") }`, true},
		{server, `"os"`, `var write = os.WriteFile`, true},
		{server, `. "os"`, `func f() { Create("x") }`, true},
		{server, `"os/exec"`, ``, true},
		{server, `"syscall"`, ``, true},
		{server, `"golang.org/x/sys/unix"`, ``, true},
		{server, `"io/ioutil"`, `func f() { ioutil.WriteFile("x", nil, 0) }`, true},
		{server, `"io/ioutil"`, `func f() { ioutil.TempFile("", "x") }`, true},
		{server, `"net/http"`, `func f(r *http.Request) { r.ParseForm() }`, false},
		{server, `"net/http"`, `func f(r *http.Request) { r.ParseMultipartForm(1) }`, true},
		{server, `"net/http"`, `func f(r *http.Request) { r.FormFile("x") }`, true},
		{server, `"` + module + `/internal/domain"`, ``, false},
		{store, `"os"`, `func openSQLite() { os.MkdirAll("x", 0) }`, false},
		{store, `"os"`, `func Open() { os.MkdirAll("x", 0) }`, true},
		{store, `"os"`, `func (s *DB) openSQLite() { os.MkdirAll("x", 0) }`, true},
		{server, `"os"`, `func openSQLite() { os.MkdirAll("x", 0) }`, true},
	}
	for _, name := range []string{"WriteFile", "Create", "CreateTemp", "Mkdir", "MkdirAll", "MkdirTemp", "OpenFile", "OpenRoot", "Rename", "Remove", "RemoveAll", "CopyFS", "Link", "Symlink", "Truncate"} {
		examples = append(examples, example{server, `"os"`, "func f() { os." + name + "() }", true})
	}
	for _, pkg := range hostOnly {
		examples = append(examples, example{server, `"` + module + "/" + pkg + `"`, "", true}, example{server, `"` + module + "/" + pkg + `/sub"`, "", true})
	}
	for _, x := range examples {
		fset := token.NewFileSet()
		f, err := parser.ParseFile(fset, "a.go", "package p\nimport "+x.imports+"\n"+x.code, parser.SkipObjectResolution)
		if err != nil {
			t.Fatal(err)
		}
		if got := diskUse(x.pkg, fset, f); (len(got) > 0) != x.bad {
			t.Errorf("%s: import %s; %s: %q", x.pkg, x.imports, x.code, got)
		}
	}
}
