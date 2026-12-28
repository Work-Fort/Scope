// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// What the approver finds out about processes, folders, accounts and sudo.

// chmodRaw sets exactly these bits, the sticky one too.
func chmodRaw(path string, mode uint32) error { return unix.Chmod(path, mode) }

func needError(t *testing.T, err error, part string) {
	t.Helper()
	if err == nil || !strings.Contains(err.Error(), part) {
		t.Fatalf("got %v, want %q", err, part)
	}
}

const (
	shortTime = 300 * time.Millisecond
	longTime  = 20 * time.Second
)

// captureScript runs a shell script as a preparation.
func captureScript(t *testing.T, script string, timeout time.Duration, cancelled bool) *captured {
	t.Helper()
	sudo := filepath.Join(tempDir(t), "sudo")
	check(t, os.WriteFile(sudo, []byte("#!/bin/sh\nwhile [ \"$1\" != -- ]; do shift; done\nshift\nexec \"$@\"\n"), 0o755))
	target, err := newTarget("/bin/sh", "/", me())
	check(t, err)
	c, err := launch{sudo: sudo, user: "x", target: target, args: []string{"-c", script}}.command()
	check(t, err)
	got, err := capture(c, timeout, shortTime, func() bool { return cancelled })
	check(t, err)
	return got
}

func TestOutputAndExitCodeAreCaptured(t *testing.T) {
	t.Parallel()
	c := captureScript(t, "echo out; echo err >&2; exit 3", longTime, false)
	if c.end != endExited || c.code != 3 || string(c.stdout) != "out\n" || string(c.stderr) != "err\n" {
		t.Fatalf("%+v", c)
	}
}

func TestTheLimitsOfAPreparationHold(t *testing.T) {
	t.Parallel()
	began := time.Now()
	for _, c := range []struct {
		script         string
		timeout        time.Duration
		cancelled      bool
		end            int
		stdout, stderr int // -1: any
	}{
		{fmt.Sprintf("head -c %d /dev/zero", maxDetails), longTime, false, endExited, maxDetails, 0},
		{fmt.Sprintf("head -c %d /dev/zero", maxDetails+1), longTime, false, endPrintedTooMuch, -1, -1},
		{"cat /dev/zero", longTime, false, endPrintedTooMuch, -1, -1},
		{"head -c 9000000 /dev/zero >&2; echo x", longTime, false, endExited, 2, maxErrors},
		{"sleep 60", shortTime, false, endTimedOut, -1, -1},
		{"sleep 60", longTime, true, endCancelled, -1, -1},
	} {
		got := captureScript(t, c.script, c.timeout, c.cancelled)
		if got.end != c.end || c.stdout >= 0 && len(got.stdout) != c.stdout || c.stderr >= 0 && len(got.stderr) != c.stderr {
			t.Errorf("%s: end %d, code %d, %d and %d bytes", c.script, got.end, got.code, len(got.stdout), len(got.stderr))
		}
	}
	if time.Since(began) > longTime {
		t.Error("too slow")
	}
}

func TestAProcessThatKeepsTheOutputOpenHoldsNothingUp(t *testing.T) {
	t.Parallel()
	began := time.Now()
	// The second one gets away: another session, and its parent is gone.
	c := captureScript(t, "echo x; sleep 60 & setsid sleep 3 & sleep 0.2", longTime, false)
	if c.end != endExited || c.code != 0 || string(c.stdout) != "x\n" {
		t.Fatalf("%+v", c)
	}
	if took := time.Since(began); took > 3*time.Second {
		t.Fatal(took)
	}
}

func TestOnlyAFileOfItsOwnIsAPlan(t *testing.T) {
	t.Parallel()
	dir := tempDir(t)
	f, err := newPlanFolder(filepath.Join(dir, "p"), "a", me(), me())
	check(t, err)
	plan, other := f.plan(), filepath.Join(dir, "other")
	refused := func(why string) {
		t.Helper()
		_, err := f.read()
		needError(t, err, why)
	}
	refused("no plan")
	check(t, os.Symlink("/etc/passwd", plan))
	refused("")
	check(t, os.Remove(plan))
	check(t, unix.Mkfifo(plan, 0o700))
	refused("regular file")
	check(t, os.Remove(plan))
	check(t, os.WriteFile(plan, nil, 0o600))
	refused("empty")
	check(t, os.WriteFile(plan, []byte("p"), 0o600))
	if b, err := f.read(); err != nil || string(b) != "p" {
		t.Fatal(b, err)
	}
	check(t, os.Link(plan, other))
	refused("regular file")
	check(t, os.Remove(other))
	check(t, os.Truncate(plan, maxPlan+1))
	refused("64 MiB")
	_, err = (&planFolder{f.path, me() + 1}).read()
	needError(t, err, "regular file")
	f.remove()
	if exists(f.path) {
		t.Fatal("it is still there")
	}
}

func TestANameWithParenthesesAndSpacesIsRead(t *testing.T) {
	t.Parallel()
	e, ok := parseStat("42 (a) S 9 (b) R 7 42 41 0 -1 4 0 0 0 0 0 0 0 0 20 0 1 0 12345 6 7\n")
	if want := (procEntry{process{42, 12345}, 7, 41, false}); !ok || e != want {
		t.Fatalf("%+v", e)
	}
	if _, ok := parseStat(""); ok {
		t.Fatal("nothing was read")
	}
	self, ok := readProcess(os.Getpid())
	if !ok || !self.isRunning() || (process{self.pid, 1}).isRunning() {
		t.Fatalf("%+v", self)
	}
}

func TestOrphansInASessionThatOursBeganAreFound(t *testing.T) {
	t.Parallel()
	entry := func(pid, parent, session int) procEntry { return procEntry{process{pid, 1}, parent, session, false} }
	processes := []procEntry{
		entry(2, 0, 0), entry(10, 1, 10),
		// sudo, its monitor in a session of its own, and the command.
		entry(20, 10, 20), entry(21, 20, 21), entry(22, 21, 21),
		entry(23, 1, 21), // Its parent has ended.
		entry(24, 21, 0), // One whose session can't be read any more.
		entry(30, 1, 30),
	}
	first := processes[2].process
	ours := map[process]bool{first: true}
	first.findAll(processes, ours)
	var pids []int
	for p := range ours {
		pids = append(pids, p.pid)
	}
	slices.Sort(pids)
	if !slices.Equal(pids, []int{20, 21, 22, 23, 24}) {
		t.Fatal(pids)
	}
}

// checkout is a folder with a few files, in a folder of its own.
func checkout(t *testing.T) (dir, root string) {
	t.Helper()
	dir = tempDir(t)
	root = filepath.Join(dir, "repo")
	check(t, os.MkdirAll(filepath.Join(root, "src/deep"), 0o755))
	for name, text := range map[string]string{"a": "1", "src/b": "2", "src/deep/c": "3"} {
		check(t, os.WriteFile(filepath.Join(root, name), []byte(text), 0o644))
	}
	check(t, os.Symlink("src/b", filepath.Join(root, "link")))
	return dir, root
}

func folderHash(t *testing.T, folders ...string) map[string]string {
	t.Helper()
	check(t, checkFolders(folders, me()))
	all, err := hashFolders(folders, me())
	check(t, err)
	if len(all) != len(folders) {
		t.Fatal(all)
	}
	return all
}

func folderRefused(t *testing.T, folder, why string) {
	t.Helper()
	_, err := hashFolders([]string{folder}, me())
	needError(t, err, why)
	if again := checkFolders([]string{folder}, me()); again == nil || again.Error() != err.Error() {
		t.Fatalf("%v, but %v", err, again)
	}
}

func TestEveryChangeOfAFolderShowsAndUndoingItToo(t *testing.T) {
	t.Parallel()
	_, root := checkout(t)
	in := func(name string) string { return filepath.Join(root, name) }
	write := func(name, text string) func() error {
		return func() error { return os.WriteFile(in(name), []byte(text), 0o644) }
	}
	remove := func(name string) func() error { return func() error { return os.Remove(in(name)) } }
	rename := func(from, to string) func() error { return func() error { return os.Rename(in(from), in(to)) } }
	mode := func(mode os.FileMode) func() error { return func() error { return os.Chmod(in("a"), mode) } }
	link := func(to string) func() error {
		return func() error { _ = os.Remove(in("link")); return os.Symlink(to, in("link")) }
	}
	first := folderHash(t, root)[root]
	if first != folderHash(t, root)[root] {
		t.Fatal("it changes by itself")
	}
	for _, c := range []struct {
		what         string
		change, undo func() error
	}{
		{"content", write("src/deep/c", "4"), write("src/deep/c", "3")},
		{"added", write("src/new", ""), remove("src/new")},
		{"empty folder", func() error { return os.Mkdir(in("src/new"), 0o755) }, remove("src/new")},
		{"removed", remove("a"), write("a", "1")},
		{"moved", rename("a", "src/a"), rename("src/a", "a")},
		{"mode", mode(0o755), mode(0o644)},
		{"link", link("a"), link("src/b")},
	} {
		check(t, c.change())
		if folderHash(t, root)[root] == first {
			t.Errorf("%s doesn't show", c.what)
		}
		check(t, c.undo())
		if folderHash(t, root)[root] != first {
			t.Errorf("%s can't be undone", c.what)
		}
	}
}

func TestOneEntryThatOthersCanChangeIsEnough(t *testing.T) {
	t.Parallel()
	_, root := checkout(t)
	for _, c := range []struct {
		name  string
		usual uint32
	}{{"src/deep/c", 0o644}, {"src/deep", 0o755}, {"", 0o755}} {
		path := filepath.Join(root, c.name)
		modes := []uint32{c.usual | 0o020, c.usual | 0o002}
		// Others could add files here, sticky or not.
		if c.usual == 0o755 {
			modes = append(modes, 0o1777)
		}
		for _, mode := range modes {
			check(t, chmodRaw(path, mode))
			folderRefused(t, root, "writable by others")
		}
		check(t, chmodRaw(path, c.usual))
	}
	folderHash(t, root)
	_, err := hashFolders([]string{root}, me()+1)
	needError(t, err, "belong to root")
	check(t, unix.Mkfifo(filepath.Join(root, "fifo"), 0o700))
	folderRefused(t, root, "neither a file")
}

func TestSymlinksLeadOnlyToWhatIsCheckedToo(t *testing.T) {
	t.Parallel()
	dir, root := checkout(t)
	outside, out := filepath.Join(dir, "outside"), filepath.Join(root, "out")
	file := filepath.Join(outside, "file")
	link := func(to string) {
		t.Helper()
		_ = os.Remove(out)
		check(t, os.Symlink(to, out))
	}
	write := func(text string) { t.Helper(); check(t, os.WriteFile(file, []byte(text), 0o644)) }
	check(t, os.Mkdir(outside, 0o755))
	write("1")
	link(file)
	before := folderHash(t, root)
	write("2")
	if maps.Equal(before, folderHash(t, root)) {
		t.Fatal("the change doesn't show")
	}
	check(t, os.Chmod(file, 0o666))
	folderRefused(t, root, "writable by others")
	check(t, os.Chmod(file, 0o644))

	link(outside)
	folderRefused(t, root, "list that folder")
	before = folderHash(t, root, outside)
	write("3")
	if maps.Equal(before, folderHash(t, root, outside)) {
		t.Fatal("the change doesn't show")
	}
	link(filepath.Join(outside, "missing"))
	folderRefused(t, root, "")
	check(t, os.Remove(out))
	// The folder may be named by a symlink, but it must be a folder.
	check(t, os.Symlink(root, filepath.Join(outside, "repo")))
	folderHash(t, filepath.Join(outside, "repo"))
	folderRefused(t, filepath.Join(root, "a"), "not a folder")
}

// loginPC is a machine with an SSH server and an account that nobody can use.
type loginPC struct {
	t    *testing.T
	dir  string
	from loginSources
}

func newLoginPC(t *testing.T) *loginPC {
	t.Helper()
	pc := &loginPC{t: t, dir: tempDir(t)}
	pc.from = loginSources{passwd: pc.path("passwd"), shadow: pc.path("shadow"), sshd: []string{pc.path("none"), pc.path("sshd")}, trusted: me()}
	check(t, os.MkdirAll(pc.path("home/.ssh"), 0o755))
	check(t, os.Chmod(pc.path("home"), 0o700))
	pc.passwd("x")
	pc.shadow("!")
	pc.sshd("authorizedkeysfile .ssh/authorized_keys .ssh/authorized_keys2", 0)
	return pc
}

func (pc *loginPC) path(name string) string { return filepath.Join(pc.dir, name) }

func (pc *loginPC) write(name, text string) {
	pc.t.Helper()
	check(pc.t, os.WriteFile(pc.path(name), []byte(text), 0o644))
}

func (pc *loginPC) passwd(password string) {
	pc.t.Helper()
	pc.write("passwd", fmt.Sprintf("root:x:0:0::/root:/bin/sh\npreview:%s:%d:100::%s:/bin/sh\n", password, me(), pc.path("home")))
}

func (pc *loginPC) shadow(hash string) {
	pc.t.Helper()
	pc.write("shadow", "root:$6$x:1::::::\npreview:"+hash+":1::::::\n")
}

// sshd is an SSH server with these settings, which fails if asked otherwise.
func (pc *loginPC) sshd(settings string, code int) {
	pc.t.Helper()
	text := fmt.Sprintf("#!/bin/sh\n[ \"$*\" = '-T -C user=preview' ] || exit 9\ncat <<'EOF'\nport 22\n%s\nEOF\necho 'no hostkeys' >&2\nexit %d\n", settings, code)
	pc.write("sshd.new", text)
	check(pc.t, os.Chmod(pc.path("sshd.new"), 0o755))
	check(pc.t, os.Rename(pc.path("sshd.new"), pc.path("sshd")))
}

func (pc *loginPC) problems() []string { return loginProblems(Account{me(), "preview"}, pc.from) }

func (pc *loginPC) refused(why string) {
	pc.t.Helper()
	if found := pc.problems(); len(found) != 1 || !strings.Contains(found[0], why) {
		pc.t.Fatalf("got %q, want %q", found, why)
	}
}

func (pc *loginPC) fine() {
	pc.t.Helper()
	if found := pc.problems(); len(found) != 0 {
		pc.t.Fatalf("%q", found)
	}
}

func TestOnlyALockedLocalAccountIsFine(t *testing.T) {
	t.Parallel()
	pc := newLoginPC(t)
	pc.fine()
	for _, locked := range []string{"*", "!!", "!$6$salt$hash", "!*"} {
		pc.shadow(locked)
		pc.fine()
	}
	for _, usable := range []string{"$6$salt$hash", "$y$j9T$x", ""} {
		pc.shadow(usable)
		pc.refused("password")
	}
	pc.shadow("!")
	for _, usable := range []string{"", "$1$old"} {
		pc.passwd(usable)
		pc.refused("password")
	}
	pc.passwd("*")
	pc.fine()
	pc.passwd("x")
	pc.write("shadow", "root:*:1::::::\n")
	pc.refused("isn't in")
	check(t, os.Remove(pc.from.shadow))
	pc.refused("shadow")
	pc.shadow("!")

	known, err := os.ReadFile(pc.from.passwd)
	check(t, err)
	pc.write("passwd", "root:x:0:0::/root:/bin/sh\n")
	pc.refused("elsewhere")
	pc.write("passwd", fmt.Sprintf("%stwin:x:%d:1::/:/bin/sh\n", known, me()))
	pc.refused("another entry for it: twin")
}

func TestKeysAreLookedForWhereSshdDoes(t *testing.T) {
	t.Parallel()
	pc := newLoginPC(t)
	const keys = "home/.ssh/authorized_keys2"
	pc.write(keys, "# none\n\n")
	pc.fine()
	pc.write(keys, "# one\nssh-ed25519 AAAA me\n")
	pc.refused("SSH keys in")
	// Only the places that count.
	check(t, os.Mkdir(pc.path("etc"), 0o755))
	pc.sshd("AuthorizedKeysFile "+pc.path("etc")+"/%u", 0)
	pc.fine()
	pc.write("etc/preview", "ssh-ed25519 AAAA me\n")
	pc.refused("etc/preview")
	pc.sshd("authorizedkeysfile %h/.ssh/authorized_keys2", 0)
	pc.refused("SSH keys in")
	check(t, os.Remove(pc.path(keys)))
	pc.fine()
	check(t, unix.Mkfifo(pc.path(keys), 0o700))
	pc.refused("not a regular file")
	pc.sshd("authorizedkeysfile none", 0)
	pc.fine()
}

func TestWhatSshdDoesNotSayIsAProblem(t *testing.T) {
	t.Parallel()
	pc := newLoginPC(t)
	pc.sshd("authorizedkeysfile none", 255)
	pc.refused("can't be found out")
	for _, settings := range []string{"passwordauthentication no", "authorizedkeysfile /keys/%k", `authorizedkeysfile "/a b/keys"`} {
		pc.sshd(settings, 0)
		pc.refused("can't be found out")
	}
	for _, elsewhere := range []string{"authorizedkeyscommand /bin/keys", "trustedusercakeys /ca.pub"} {
		settings := "authorizedkeysfile none\n" + elsewhere
		pc.sshd(settings, 0)
		pc.refused("PubkeyAuthentication no")
		pc.sshd(settings+"\npubkeyauthentication no", 0)
		pc.fine()
	}
	pc.sshd("authorizedkeysfile none\nauthorizedkeyscommand none\ntrustedusercakeys none", 0)
	pc.fine()
	check(t, os.Chmod(pc.path("sshd"), 0o777))
	pc.refused("writable by others")
	check(t, os.Remove(pc.path("sshd")))
	pc.fine()
}

func TestNobodyElseCanChangeTheHome(t *testing.T) {
	t.Parallel()
	pc := newLoginPC(t)
	for _, open := range []uint32{0o770, 0o702, 0o1777} {
		check(t, chmodRaw(pc.path("home"), open))
		pc.refused("home folder")
	}
	check(t, os.RemoveAll(pc.path("home")))
	pc.fine()
	check(t, chmodRaw(pc.dir, 0o777))
	// The fake sshd is in there too.
	check(t, os.Remove(pc.path("sshd")))
	pc.refused("can be created by others")
}

const testWrapper = "/usr/bin/workfort-sudo-approve"

func listedRules(rules string) string {
	return "Matching Defaults entries for bot on pc:\n    env_reset, secure_path=/usr/bin\n\n" +
		"User bot may run the following commands on pc:\n" + rules
}

func TestOnlyTheWrapperIsAllowed(t *testing.T) {
	t.Parallel()
	others := func(rules string) []string {
		t.Helper()
		found, err := otherRules("bot", testWrapper, listedRules(rules))
		check(t, err)
		return found
	}
	for _, rule := range []string{"(root) NOPASSWD: " + testWrapper, "(root) " + testWrapper} {
		if found := others("    " + rule + "\n"); len(found) != 0 {
			t.Error(found)
		}
	}
	for _, rule := range []string{
		"(ALL : ALL) ALL",
		"(ALL) NOPASSWD: ALL",
		"(root) NOPASSWD: /usr/bin/pacman",
		"(root) NOPASSWD: " + testWrapper + ", /usr/bin/pacman",
		"(root) SETENV: " + testWrapper,
		"(root) NOPASSWD: " + testWrapper + "2",
		"something new",
	} {
		if found := others("    " + rule + "\n"); !slices.Equal(found, []string{rule}) {
			t.Errorf("%s: %q", rule, found)
		}
	}
	if found := others("    (root) NOPASSWD: " + testWrapper + "\n    (ALL) ALL\n"); !slices.Equal(found, []string{"(ALL) ALL"}) {
		t.Error(found)
	}
}

func TestNoRulesAndUnknownOutputDiffer(t *testing.T) {
	t.Parallel()
	if found, err := otherRules("bot", testWrapper, "User bot is not allowed to run sudo on pc.\n"); err != nil || len(found) != 0 {
		t.Error(found, err)
	}
	for _, unknown := range []string{"", "sudo: a password is required", "User bob is not allowed to run sudo on pc.", listedRules("")} {
		if _, err := otherRules("bot", testWrapper, unknown); err == nil {
			t.Errorf("%q was understood", unknown)
		}
	}
}
