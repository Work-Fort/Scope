// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"errors"
	"fmt"
	"path"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Works out what a request would run, what to warn about, and, once it is approved, whether
// that is still the same.

// Target is the program and folder of a request, pinned to what they are now.
type Target struct {
	// RunPath is the path that is run. It may be a symlink, because programs such as
	// modprobe and reboot go by the name they are called with.
	RunPath string `json:"run_path"`
	// Executable is the program file itself.
	Executable       string `json:"executable"`
	ExecutableSHA256 string `json:"executable_sha256"`
	Cwd              string `json:"cwd"`
	CwdDev           uint64 `json:"cwd_dev"`
	CwdIno           uint64 `json:"cwd_ino"`
}

type prepared struct {
	target Target
	// interpreterArg is what stands between the program and a script's path (from its #! line).
	interpreterArg *string
	// args is everything after the program, or after the script's path.
	args     []string
	warnings []string
	// plain: the notification may offer Approve, the limit on length aside.
	plain bool
	// preparationAccount is the account that would prepare the job that this installs.
	preparationAccount string
}

func newTarget(runPath, cwd string, trusted uint32) (t Target, err error) {
	if t.RunPath, t.Executable, err = resolveProgram(runPath, trusted); err != nil {
		return t, err
	}
	m, err := stat(cwd)
	if err != nil {
		return t, at(cwd, err)
	}
	if !isDir(m) {
		return t, fmt.Errorf("%s is not a directory", cwd)
	}
	t.Cwd, t.CwdDev, t.CwdIno = cwd, uint64(m.Dev), m.Ino
	t.ExecutableSHA256, err = hashFile(t.Executable)
	return t, err
}

// checkUnchanged fails when the program or the folder is no longer what was asked for.
func (t Target) checkUnchanged(trusted uint32) error {
	now, err := newTarget(t.RunPath, t.Cwd, trusted)
	if err != nil {
		return err
	}
	if now.Executable != t.Executable || now.ExecutableSHA256 != t.ExecutableSHA256 {
		return fmt.Errorf("the program %s changed after the request was made", t.RunPath)
	}
	real, err := canonical(t.Cwd)
	if err != nil {
		return err
	}
	if now != t || real != t.Cwd {
		return fmt.Errorf("the folder %s changed after the request was made", t.Cwd)
	}
	return nil
}

// resolveProgram is the path to run and the file it leads to. It refuses a program that
// anyone but root can change: it could be swapped after the check and before it runs.
func resolveProgram(p string, trusted uint32) (runPath, executable string, err error) {
	if executable, err = canonical(p); err != nil {
		return "", "", at(p, err)
	}
	if err := onlyChangeableBy(executable, trusted); err != nil {
		return "", "", fmt.Errorf("only root may be able to change the program, but %w. For a script of your own, use --script", err)
	}
	m, err := stat(executable)
	if err != nil {
		return "", "", at(p, err)
	}
	if !isFile(m) || m.Mode&0o111 == 0 {
		return "", "", fmt.Errorf("%s is not a program", executable)
	}
	if runPath = trustedAlias(p, trusted); runPath == "" {
		runPath = executable
	}
	if !utf8.ValidString(executable) || !utf8.ValidString(runPath) {
		return "", "", fmt.Errorf("%q is not valid UTF-8", executable)
	}
	return runPath, executable, nil
}

// trustedAlias is p with its folder resolved, when only root can change each symlink on the
// way to the program. "": others can.
func trustedAlias(p string, trusted uint32) string {
	next, alias := p, ""
	for range 40 {
		next = strings.TrimRight(next, "/")
		slash := strings.LastIndexByte(next, '/')
		name := next[slash+1:]
		if slash < 0 || name == "" || name == "." || name == ".." {
			return ""
		}
		dir, err := canonical(next[:slash] + "/")
		if err != nil || onlyChangeableBy(dir, trusted) != nil {
			return ""
		}
		here := join(dir, name)
		if alias == "" {
			alias = here
		}
		m, err := lstat(here)
		if err != nil || !isLink(m) {
			return alias
		}
		target, ok := readLink(here)
		if !ok {
			return ""
		}
		next = join(dir, target)
	}
	return ""
}

// checkAgentID: whether this can be the ID of an agent to wake. Flow knows whether it is one.
func checkAgentID(id string) error {
	if id == "" || len(id) > 128 || !only(id, "_-.:") {
		return errors.New("the agent ID to notify is not valid")
	}
	return nil
}

func size(argv []string) (n int) {
	for _, a := range argv {
		n += len(a) + 1
	}
	return n
}

func anyHidden(s string) bool { return strings.ContainsFunc(s, hidden) }

// oddText: hidden characters other than line breaks and tabs.
func oddText(s string) bool {
	return strings.ContainsFunc(s, func(c rune) bool { return hidden(c) && c != '\n' && c != '\t' })
}

func printable(s string) bool {
	return !strings.ContainsFunc(s, func(c rune) bool { return c < ' ' || c > '~' })
}

// prepare checks a submission. It runs as root on what an agent sent, so it reads only
// programs (which must be root's own regular files) and file metadata. ownPaths are the
// approver's own files and folders, which decide what may run.
func prepare(submit Submit, trusted uint32, ownPaths []string) (*prepared, error) {
	if size(submit.Argv) > maxArgv {
		return nil, fmt.Errorf("the command is longer than %d bytes", maxArgv)
	}
	nul := func(s string) bool { return strings.ContainsRune(s, 0) }
	if slices.ContainsFunc(submit.Argv, nul) || nul(submit.Cwd) {
		return nil, errors.New("the command contains a NUL character")
	}
	if submit.NotifyAgentID != nil {
		if err := checkAgentID(*submit.NotifyAgentID); err != nil {
			return nil, err
		}
	}
	if !strings.HasPrefix(submit.Cwd, "/") {
		return nil, errors.New("the folder must be an absolute path")
	}
	cwd, err := canonical(submit.Cwd)
	if err != nil {
		return nil, at(submit.Cwd, err)
	}
	if !utf8.ValidString(cwd) {
		return nil, fmt.Errorf("%q is not valid UTF-8", cwd)
	}

	p := &prepared{warnings: []string{}}
	warn := func(text string) {
		if text != "" {
			p.warnings = append(p.warnings, text)
		}
	}
	var program string
	if submit.Script != nil {
		if program, p.interpreterArg, err = interpreter(*submit.Script); err != nil {
			return nil, err
		}
		if oddText(*submit.Script) {
			warn("The script contains control or invisible characters")
		}
		p.args = submit.Argv
	} else {
		if len(submit.Argv) == 0 {
			return nil, errors.New("the command is empty")
		}
		if program, err = findProgram(submit.Argv[0], cwd); err != nil {
			return nil, err
		}
		p.args = submit.Argv[1:]
	}
	if p.target, err = newTarget(program, cwd, trusted); err != nil {
		return nil, err
	}
	switch {
	case submit.Script != nil && p.target.isApprover():
		job, about, err := jobWarnings(*submit.Script, p.interpreterArg, p.args, trusted)
		if err != nil {
			return nil, err
		}
		p.warnings = append(p.warnings, about...)
		if job.Preparation != nil {
			p.preparationAccount = job.Preparation.Account
		}
	case submit.Script != nil:
		p.warnings = append(p.warnings, scriptPowerWarnings(*submit.Script, p.target.isShell())...)
	default:
		warn(p.target.programWarning())
		warn(p.target.powerWarning(p.args))
		// With a warning it takes a look in Review: a job is never switched on from a
		// notification.
		if p.target.isApprover() && slices.Contains(p.args, "job-on") {
			warn("This switches a fixed job back on, so that the accounts in its file can start it again")
		}
	}
	if slices.ContainsFunc(p.args, anyHidden) || anyHidden(submit.Cwd) {
		warn("The command contains control or invisible characters")
	}
	if othersCan(cwd, trusted) != "" {
		warn(fmt.Sprintf("The folder %q can be changed by others until the command runs, and programs may read settings from it", cwd))
	}
	for _, arg := range p.args {
		warn(changeableFile(arg, cwd, trusted))
	}
	own := newOwnPlaces(ownPaths)
	// Many harmless commands run in /, so a folder above them is fine here.
	if own.reachedBy(cwd) == leadsOwn {
		warn(fmt.Sprintf("The folder %q %s", cwd, ownFiles))
	} else {
		for _, arg := range p.args {
			warn(own.warning(arg, cwd))
		}
	}
	p.plain = submit.Script == nil && len(p.warnings) == 0 && printable(p.target.RunPath) &&
		printable(p.target.Executable) && printable(cwd) &&
		!slices.ContainsFunc(p.args, func(a string) bool { return !printable(a) })
	return p, nil
}

// interpreter is the program and argument of a script's #! line, as the kernel reads it.
func interpreter(script string) (program string, arg *string, err error) {
	if len(script) > maxScript {
		return "", nil, errors.New("the script is " + scriptTooLong)
	}
	if strings.ContainsRune(script, 0) {
		return "", nil, errors.New("the script contains a NUL character")
	}
	rest, ok := strings.CutPrefix(script, "#!")
	if !ok {
		return "", nil, errors.New("the script must start with a #! line, such as #!/bin/bash")
	}
	line, _, _ := strings.Cut(rest, "\n")
	if len(line) > 250 || oddText(line) {
		return "", nil, errors.New("the script's #! line is too long or has a control character")
	}
	line = strings.Trim(line, " \t")
	program = line
	if i := strings.IndexAny(line, " \t"); i >= 0 {
		a := strings.TrimLeft(line[i:], " \t")
		program, arg = line[:i], &a
	}
	if !strings.HasPrefix(program, "/") {
		return "", nil, errors.New("the script's #! line must name an absolute path")
	}
	// env would only be a detour, and hide which program runs.
	if path.Base(program) == "env" {
		if arg == nil || *arg == "" || strings.HasPrefix(*arg, "-") || strings.ContainsAny(*arg, "= \t/") {
			return "", nil, errors.New("after #!/usr/bin/env, only the name of a program is supported")
		}
		program, err = findProgram(*arg, "/")
		return program, nil, err
	}
	return program, arg, nil
}

// hidden: characters that don't show, or change how the text around them shows.
func hidden(c rune) bool {
	switch c {
	case 0xad, 0x34f, 0x61c, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x3164, 0xfeff, 0xffa0:
		return true
	}
	in := func(from, to rune) bool { return c >= from && c <= to }
	return unicode.IsControl(c) || in(0x180b, 0x180f) || in(0x200b, 0x200f) || in(0x2028, 0x202e) ||
		in(0x2060, 0x206f) || in(0xfe00, 0xfe0f) || in(0xfff0, 0xfffb) || in(0xe0000, 0xe0fff)
}

const approver = "workfort-sudo-approver"

var (
	shells = strings.Fields(`sh bash dash zsh fish ksh mksh ash csh tcsh nu pwsh busybox toybox python perl ruby node
		nodejs deno bun lua luajit php tclsh expect awk gawk mawk nawk guile osascript`)
	editors = strings.Fields(`vi vim nvim view vimdiff ex ed red nano rnano pico emacs emacsclient micro hx helix kak
		joe mcedit visudo vipw vigr sudoedit less more most man`)
	launchers = strings.Fields(`env xargs find fd parallel sudo su doas pkexec run0 runuser setpriv nohup setsid timeout
		nice ionice chrt taskset stdbuf time flock watch script systemd-run chroot unshare nsenter ssh gdb strace
		ltrace make git tar docker podman crontab at batch`)
	// codeShells: scripts for these are shell code.
	codeShells = strings.Fields("sh bash dash zsh fish ksh mksh ash")
)

// names are both names of the program: the one it is called by comes first. reboot is often
// a symlink to systemctl, which goes by that.
func (t Target) names() [2]string { return [2]string{path.Base(t.RunPath), path.Base(t.Executable)} }

// isApprover: this is the program that installs jobs, by either of its names.
func (t Target) isApprover() bool {
	n := t.names()
	return n[0] == approver || n[1] == approver
}

func (t Target) isShell() bool {
	n := t.names()
	return slices.Contains(codeShells, n[0]) || slices.Contains(codeShells, n[1])
}

// jobWarnings is what an admin must know before approving a script that installs itself as a
// job. It fails when the job couldn't be installed, so that nobody approves it in vain.
func jobWarnings(script string, action *string, args []string, trusted uint32) (*Definition, []string, error) {
	if action == nil || *action != "install-job" || len(args) > 0 {
		return nil, nil, errors.New("a script for " + approver +
			" must be a job file with install-job in its #! line, and takes no arguments")
	}
	job, target, err := checkDefinition(script, trusted)
	if err != nil {
		return nil, nil, fmt.Errorf("the job file can't be installed: %w", err)
	}
	accounts := strings.Join(job.Accounts, ", ")
	installs := "This installs the job " + job.Name + ". " + accounts
	if job.AskEveryTime {
		installs += " can then ask to run it as root, and an admin approves each run"
	} else {
		installs += " can then run it as root at any time, without asking"
	}
	warnings := []string{installs}
	if job.Preparation != nil {
		warnings = append(warnings, "The job's preparation runs as "+job.Preparation.Account+
			" at any time, without asking, and says what the admin sees")
	}
	if w := target.programWarning(); w != "" {
		warnings = append(warnings, "The job's program "+w)
	}
	var shown []string
	for _, a := range job.Args {
		switch {
		case a.Input != "":
			shown = append(shown, "<"+a.Input+">")
		case a.SavedPlan:
			shown = append(shown, "<saved plan>")
		default:
			shown = append(shown, a.Fixed)
		}
	}
	if w := target.powerWarning(shown); w != "" {
		warnings = append(warnings, "In the job: "+w)
	}
	return job, warnings, nil
}

// programWarning warns about a program that can do anything, whatever the command looks like.
func (t Target) programWarning() string {
	for _, name := range t.names() {
		// python3.13 -> python
		base := strings.TrimRight(name, "0123456789.-")
		is := func(list []string) bool { return slices.Contains(list, name) || slices.Contains(list, base) }
		switch {
		case name == approver:
			return name + " can change which jobs run as root without asking"
		case is(shells):
			return name + " is a shell or interpreter: it can run anything"
		case is(editors):
			return name + " is an editor or viewer: it can start other programs"
		case is(launchers):
			return name + " can start other programs"
		}
	}
	return ""
}

func (t Target) powerWarning(args []string) string {
	if w := powerWarning(t.RunPath, args); w != "" {
		return w
	}
	return powerWarning(t.Executable, args)
}

// changeableFile warns about an argument naming a file that others can still change or
// create after an admin has read the command.
func changeableFile(arg, cwd string, trusted uint32) string {
	seen := map[string]bool{"": true}
	for _, name := range pathsIn(arg) {
		if seen[name] {
			continue
		}
		seen[name] = true
		how := othersCan(join(cwd, name), trusted)
		// A plain word is rarely a file: it counts only if there is one.
		if how == "" || how == created && !strings.Contains(name, "/") {
			continue
		}
		return fmt.Sprintf("%q can be %s by others until the command runs", name, how)
	}
	return ""
}

const (
	ownFiles = "belongs to the sudo approver: a change there can switch jobs on or change what runs as root"
	// maxPath is the longest path that the kernel takes.
	maxPath = 4096
)

// ownPlaces is where the approver's own files and folders are.
type ownPlaces struct {
	// places have their symlinks resolved. When one of them is a symlink itself, that link
	// counts too: without it, the files are gone.
	places []string
	// way is every place on the way to them, symlinks included.
	way []string
}

// Where a path leads.
const (
	leadsElsewhere = iota
	leadsOwn       // Into or through the approver's own files.
	leadsAbove     // To a folder that has them somewhere in it.
	leadsUnknown
)

func newOwnPlaces(paths []string) (o ownPlaces) {
	for _, p := range paths {
		if end, ok := follow(p, func(place string) { o.way = append(o.way, place) }); ok {
			o.places = append(o.places, end)
		}
		p = strings.TrimRight(p, "/")
		slash := strings.LastIndexByte(p, '/')
		if name := p[slash+1:]; slash >= 0 && name != "" && name != "." && name != ".." {
			if parent, ok := follow(p[:slash+1], func(string) {}); ok {
				o.places = append(o.places, join(parent, name))
			}
		}
	}
	return o
}

func (o ownPlaces) reachedBy(p string) int {
	own := false
	end, ok := follow(p, func(place string) {
		own = own || slices.ContainsFunc(o.places, func(p string) bool { return within(place, p) })
	})
	switch {
	case own:
		return leadsOwn
	case !ok:
		return leadsUnknown
	// Only the end counts: every path in /etc passes through /etc.
	case slices.ContainsFunc(o.way, func(p string) bool { return within(p, end) }):
		return leadsAbove
	}
	return leadsElsewhere
}

// warning warns about an argument naming one of the approver's own files, or a folder that
// contains them. Deleting the state of a job, for one, switches it back on.
func (o ownPlaces) warning(arg, cwd string) string {
	seen := map[string]bool{"": true}
	for _, name := range pathsIn(arg) {
		if seen[name] || len(name) >= maxPath {
			continue
		}
		seen[name] = true
		switch o.reachedBy(join(cwd, name)) {
		case leadsOwn:
			return fmt.Sprintf("%q %s", name, ownFiles)
		case leadsAbove:
			return fmt.Sprintf("%q contains the sudo approver's files: a change to them can switch jobs on or change what runs as root", name)
		case leadsUnknown:
			return fmt.Sprintf("%q can lead elsewhere when the command runs, even to the sudo approver's own files", name)
		}
	}
	return ""
}

// pathsIn is everything in an argument that a program could take for a path, such as in
// --file=x, -f/x, @/x, file:///x and /x:/y.
func pathsIn(arg string) (found []string) {
	split := strings.FieldsFunc(arg, func(c rune) bool { return unicode.IsSpace(c) || strings.ContainsRune(`=:,;@'"`, c) })
	for _, part := range append([]string{arg}, split...) {
		found = append(found, part)
		option := strings.HasPrefix(part, "-") && !strings.HasPrefix(part, "--")
		if i := strings.IndexByte(part, '/'); i >= 0 {
			rest := part[i:]
			named := slices.ContainsFunc(parts(rest), func(n string) bool { return n != ".." })
			// The end of web/ or web/.. is not the root folder. That of -xC/ is.
			if rest == part || option || named {
				found = append(found, rest)
			}
		}
		// -fNAME
		if option && len(part) > 1 {
			_, n := utf8.DecodeRuneInString(part[1:])
			found = append(found, part[1+n:])
		}
	}
	return found
}

// oneLine is the command as one line, quoted for a shell. Only to measure and show it.
func oneLine(argv []string) string {
	quoted := make([]string, len(argv))
	for i, a := range argv {
		if quoted[i] = a; a == "" || !only(a, "_-./:=@%+,") {
			quoted[i] = "'" + strings.ReplaceAll(a, "'", `'\''`) + "'"
		}
	}
	return strings.Join(quoted, " ")
}
