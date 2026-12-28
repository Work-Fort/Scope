// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Job files: commands that were approved once, with the few values that may differ from run
// to run. A job file is as trusted as the config: only root can change it, and an agent gets
// one installed only through a request that an admin approves.

const (
	maxInput       = 1024 // The longest value of an input, in bytes.
	maxInputs      = 16
	maxDescription = 1000 // An admin reads it above each preview.
	maxTimeout     = 86_400
)

// Definition is a job.
type Definition struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	// Executable is the program, as an absolute path.
	Executable string `json:"executable"`
	Args       []Arg  `json:"args"`
	// Accounts are the Linux accounts that may start it.
	Accounts []string `json:"accounts"`
	// TimeoutSeconds: a run that takes longer is stopped.
	TimeoutSeconds uint64 `json:"timeout_seconds"`
	// Cwd is the folder it runs in.
	Cwd string `json:"cwd"`
	// Files are every other file that the program reads or runs: scripts, configs. They are
	// checked before each run.
	Files []string `json:"files"`
	// Folders are those that the program or the preparation reads files from, such as a
	// checkout. Everything in them is checked before each run.
	Folders []string         `json:"folders"`
	Inputs  map[string]Input `json:"inputs"`
	// AskEveryTime: an admin approves each run, always in the Review window.
	AskEveryTime bool `json:"ask_every_time"`
	// Preparation runs before an admin is asked. What it prints is what the admin reviews.
	Preparation *Preparation `json:"preparation,omitempty"`
}

// Preparation is a command that shows what a run would do. It never runs as root.
type Preparation struct {
	// Account is the unprivileged Linux account it runs as. No agent may control it: it says
	// what the admin gets to see.
	Account        string   `json:"account"`
	Executable     string   `json:"executable"`
	Args           []Arg    `json:"args"`
	TimeoutSeconds uint64   `json:"timeout_seconds"`
	Cwd            string   `json:"cwd"`
	Files          []string `json:"files"`
}

// Arg is one whole argument: a fixed text, an input, or the path of the file that the
// preparation writes and the approved run gets. Each of these has its own file, and the
// run's is a copy that only root can change. An input can't be a part of an argument, by
// design.
type Arg struct {
	Fixed     string
	Input     string
	SavedPlan bool
}

func (a Arg) isFixed() bool { return a.Input == "" && !a.SavedPlan }

// MarshalJSON writes it as in the job file.
func (a Arg) MarshalJSON() ([]byte, error) {
	switch {
	case a.SavedPlan:
		return encode(map[string]bool{"saved_plan": true})
	case a.Input != "":
		return encode(map[string]string{"input": a.Input})
	}
	return encode(a.Fixed)
}

// UnmarshalJSON reads what MarshalJSON writes.
func (a *Arg) UnmarshalJSON(b []byte) error {
	var v any
	if err := json.Unmarshal(b, &v); err != nil {
		return err
	}
	arg, err := parseArg(v)
	*a = arg
	return err
}

func parseArg(v any) (Arg, error) {
	if text, ok := v.(string); ok {
		return Arg{Fixed: text}, nil
	}
	if m, ok := v.(map[string]any); ok && len(m) == 1 {
		if name, ok := m["input"].(string); ok {
			if name == "" {
				return Arg{}, errors.New(`there is no input ""`)
			}
			return Arg{Input: name}, nil
		}
		if saved, ok := m["saved_plan"].(bool); ok {
			if !saved {
				return Arg{}, errors.New("saved_plan can only be true")
			}
			return Arg{SavedPlan: true}, nil
		}
	}
	return Arg{}, errors.New("an argument must be a text, { input = NAME } or { saved_plan = true }")
}

// Input has either choices or a pattern, a regular expression for the whole value.
type Input struct {
	Description *string  `json:"description,omitempty"`
	Choices     []string `json:"choices,omitempty"`
	Pattern     *string  `json:"pattern,omitempty"`
}

// validJobName: also what makes a job's name safe as a file name.
func validJobName(name string) bool {
	return name != "" && len(name) <= 64 && name[0] != '-' && only(name, "-") && strings.ToLower(name) == name
}

// checkValue is what holds for every value, whatever the job file says.
func checkValue(value string) error {
	switch {
	case value == "":
		return errors.New("it is empty")
	case len(value) > maxInput:
		return errors.New("it is longer than 1024 bytes")
	// The program would take it for an option.
	case value[0] == '-':
		return errors.New("it starts with -")
	case !printable(value):
		return errors.New("it has a character that is not printable ASCII")
	}
	return nil
}

// whole is the pattern, for the whole value only.
func whole(pattern string) (*regexp.Regexp, error) {
	if err := sameInRust(pattern); err != nil {
		return nil, err
	}
	// On its own first: `a)|(b` would get out of the group around it.
	if _, err := regexp.Compile(pattern); err != nil {
		return nil, err
	}
	return regexp.Compile(`\A(?:` + pattern + `)\z`)
}

// sameInRust refuses the few forms that the Rust approver reads differently, or not at all.
// In its classes, [ begins another class, and &&, -- and ~~ combine two. Here they would be
// plain characters, and the class would allow more than its author meant.
func sameInRust(pattern string) error {
	class := false
	for i := 0; i < len(pattern); i++ {
		rest := pattern[i:]
		switch {
		case rest[0] == '\\':
			if len(rest) > 1 && strings.IndexByte("QEC1234567", rest[1]) >= 0 {
				return fmt.Errorf(`\%c is not supported`, rest[1])
			}
			i++
		case !class && rest[0] == '[':
			class = true
			// A ] right at the start is a plain character.
			if strings.HasPrefix(rest[1:], "^") {
				i++
			}
			if strings.HasPrefix(pattern[i+1:], "]") {
				i++
			}
		case class && rest[0] == ']':
			class = false
		case class && strings.HasPrefix(rest, "[:"):
			end := strings.Index(rest, ":]")
			if end < 0 {
				return errors.New("write [ as \\[ in a class")
			}
			i += end + 1
		case class && (rest[0] == '[' || strings.HasPrefix(rest, "&&") || strings.HasPrefix(rest, "--") || strings.HasPrefix(rest, "~~")):
			return errors.New("classes in classes, &&, -- and ~~ are not supported: write [, &, - and ~ with a \\")
		}
	}
	return nil
}

func (in Input) validate() error {
	switch {
	case in.Choices != nil && in.Pattern == nil:
		if len(in.Choices) == 0 {
			return errors.New("choices is empty")
		}
		for _, c := range in.Choices {
			if err := checkValue(c); err != nil {
				return fmt.Errorf("the choice %q: %w", c, err)
			}
		}
		return nil
	case in.Choices == nil && in.Pattern != nil:
		_, err := whole(*in.Pattern)
		return err
	}
	return errors.New("it needs either choices or a pattern")
}

func (in Input) check(value string) error {
	if err := checkValue(value); err != nil {
		return err
	}
	if in.Choices != nil {
		if !slices.Contains(in.Choices, value) {
			return fmt.Errorf("%q is not one of %s", value, strings.Join(in.Choices, ", "))
		}
		return nil
	}
	if in.Pattern == nil {
		return errors.New("it has no pattern")
	}
	re, err := whole(*in.Pattern)
	if err != nil {
		return err
	}
	if !re.MatchString(value) {
		return fmt.Errorf("%q doesn't match %s as a whole", value, *in.Pattern)
	}
	return nil
}

func (t *table) args(name string) []Arg {
	list, _ := take[[]any](t, name, false)
	args := make([]Arg, 0, len(list))
	for _, v := range list {
		a, err := parseArg(v)
		if err != nil {
			t.fail("%s: %w", name, err)
		}
		args = append(args, a)
	}
	return args
}

// parseDefinition reads the text of a job file.
func parseDefinition(text string) (*Definition, error) {
	t, err := parseTOML(text)
	if err != nil {
		return nil, err
	}
	d := &Definition{
		Name: t.need("name"), Description: t.need("description"), Executable: t.need("executable"),
		Args: t.args("args"), Accounts: t.texts("accounts", true), Cwd: optional(t, "cwd", "/"),
		Files: t.texts("files", false), Folders: t.texts("folders", false), Inputs: map[string]Input{},
		AskEveryTime: optional(t, "ask_every_time", false),
	}
	seconds, _ := take[int64](t, "timeout_seconds", true)
	d.TimeoutSeconds = uint64(max(seconds, 0))
	inputs, _ := take[map[string]any](t, "inputs", false)
	for name, v := range inputs {
		m, ok := v.(map[string]any)
		if !ok {
			t.fail("input %s: %w", name, errNotTable)
		}
		it := &table{in: m}
		var in Input
		if _, there := m["choices"]; there {
			in.Choices = it.texts("choices", true)
		}
		if s, ok := take[string](it, "description", false); ok {
			in.Description = &s
		}
		if s, ok := take[string](it, "pattern", false); ok {
			in.Pattern = &s
		}
		if err := it.end(); err != nil {
			t.fail("input %s: %w", name, err)
		}
		d.Inputs[name] = in
	}
	if m, ok := take[map[string]any](t, "preparation", false); ok {
		pt := &table{in: m}
		p := &Preparation{Account: pt.need("account"), Executable: pt.need("executable"), Args: pt.args("args"),
			Cwd: optional(pt, "cwd", "/"), Files: pt.texts("files", false)}
		seconds, _ := take[int64](pt, "timeout_seconds", true)
		p.TimeoutSeconds = uint64(max(seconds, 0))
		if err := pt.end(); err != nil {
			t.fail("preparation: %w", err)
		}
		d.Preparation = p
	}
	if err := t.end(); err != nil {
		return nil, err
	}
	return d, d.validate()
}

func fixedArgs(args []Arg) (fixed []string) {
	for _, a := range args {
		if a.isFixed() {
			fixed = append(fixed, a.Fixed)
		}
	}
	return fixed
}

// checkDefinition reads a job file and checks everything but the values of its inputs and
// what is in its folders. It returns the job and its program.
func checkDefinition(text string, trusted uint32) (*Definition, Target, error) {
	d, err := parseDefinition(text)
	if err != nil {
		return nil, Target{}, err
	}
	target, err := d.checkFiles(fixedArgs(d.Args), trusted)
	if err != nil {
		return nil, Target{}, err
	}
	for _, f := range d.Folders {
		if _, err := resolveFolder(f, trusted); err != nil {
			return nil, Target{}, err
		}
	}
	if p := d.Preparation; p != nil {
		if _, err := p.checkFiles(fixedArgs(p.Args), trusted); err != nil {
			return nil, Target{}, fmt.Errorf("preparation: %w", err)
		}
	}
	return d, target, nil
}

func (d *Definition) validate() error {
	switch {
	case !validJobName(d.Name):
		return errors.New("name must be 1 to 64 lowercase letters, digits and -, and not start with -")
	case strings.TrimSpace(d.Description) == "" || anyHidden(d.Description):
		return errors.New("description must be one line of visible text")
	case len(d.Description) > maxDescription:
		return fmt.Errorf("description is longer than %d bytes", maxDescription)
	}
	for _, f := range d.Folders {
		if !strings.HasPrefix(f, "/") {
			return fmt.Errorf("%s must be an absolute path", f)
		}
	}
	// An admin reads these names in a warning, so they can't be sentences.
	odd := func(a string) bool {
		return a == "" || strings.ContainsFunc(a, func(c rune) bool { return unicode.IsSpace(c) || hidden(c) })
	}
	if len(d.Accounts) == 0 || slices.ContainsFunc(d.Accounts, odd) {
		return errors.New("accounts must list at least one account, by names without spaces")
	}
	if err := checkProgram(d.Executable, d.Cwd, d.Files, d.TimeoutSeconds); err != nil {
		return err
	}
	all, prepared := slices.Clone(d.Args), 0
	if p := d.Preparation; p != nil {
		if !d.AskEveryTime {
			return errors.New("a preparation needs ask_every_time = true")
		}
		if err := p.validate(d.Accounts); err != nil {
			return fmt.Errorf("preparation: %w", err)
		}
		all, prepared = append(all, p.Args...), plans(p.Args)
	}
	if len(d.Inputs) > maxInputs {
		return fmt.Errorf("a job can have %d inputs at most", maxInputs)
	}
	names := slices.Sorted(maps.Keys(d.Inputs))
	for _, name := range names {
		if name == "" || len(name) > 64 || !only(name, "_-") {
			return fmt.Errorf("the input name %q is not valid", name)
		}
		if err := d.Inputs[name].validate(); err != nil {
			return fmt.Errorf("input %s: %w", name, err)
		}
	}
	used := map[string]bool{}
	for _, a := range all {
		if strings.ContainsRune(a.Fixed, 0) {
			return errors.New("an argument contains a NUL character")
		}
		if _, known := d.Inputs[a.Input]; a.Input != "" && !known {
			return fmt.Errorf("there is no input %q", a.Input)
		}
		used[a.Input] = true
	}
	// A plan that only one of them knows would be reviewed and not used, or used and not made.
	if plans(d.Args) != prepared || prepared > 1 {
		return errors.New("saved_plan must be one argument of the preparation and one of the job, or of neither")
	}
	for _, name := range names {
		if !used[name] {
			return fmt.Errorf("the input %s is not used in args", name)
		}
	}
	return nil
}

// savesPlan: the preparation hands a file to the approved run.
func (d *Definition) savesPlan() bool { return plans(d.Args) > 0 }

// unseenInputs are the inputs that only the preparation gets, so that the command that an
// admin approves doesn't show them.
func (d *Definition) unseenInputs() (unseen []string) {
	for _, name := range slices.Sorted(maps.Keys(d.Inputs)) {
		if !slices.ContainsFunc(d.Args, func(a Arg) bool { return a.Input == name }) {
			unseen = append(unseen, name)
		}
	}
	return unseen
}

// checkInputs checks that these are the job's inputs, each with a value it allows.
func (d *Definition) checkInputs(inputs map[string]string) error {
	names := slices.Sorted(maps.Keys(d.Inputs))
	for name := range inputs {
		if _, known := d.Inputs[name]; known {
			continue
		}
		if len(names) == 0 {
			return errors.New("this job has no inputs")
		}
		return fmt.Errorf("this job's inputs are %s and no others", strings.Join(names, ", "))
	}
	for _, name := range names {
		value, given := inputs[name]
		if !given {
			return fmt.Errorf("the input %s is missing", name)
		}
		if err := d.Inputs[name].check(value); err != nil {
			return fmt.Errorf("input %s: %w", name, err)
		}
	}
	return nil
}

func (d *Definition) checkFiles(args []string, trusted uint32) (Target, error) {
	return checkProgramFiles(d.Executable, d.Cwd, d.Files, args, trusted)
}

// pins are the SHA-256 of each file that the job names, to notice between the preparation
// and the approved run that one was replaced.
func (d *Definition) pins(args []string) (map[string]string, error) {
	named := slices.Clone(d.Files)
	for _, a := range args {
		path := join(d.Cwd, a)
		if m, err := stat(path); err == nil && isFile(m) {
			named = append(named, path)
		}
	}
	pins := map[string]string{}
	for _, path := range named {
		real, err := canonical(path)
		if err != nil {
			return nil, at(path, err)
		}
		if pins[path], err = hashFile(real); err != nil {
			return nil, err
		}
	}
	return pins, nil
}

func (p *Preparation) validate(starters []string) error {
	// It becomes an argument of sudo -u.
	if p.Account == "" || p.Account[0] == '-' || !only(p.Account, "_-.") {
		return errors.New("account must be the name of a Linux account")
	}
	if p.Account == "root" || slices.Contains(starters, p.Account) {
		return fmt.Errorf("it can't run as %s: it needs an account of its own, not root and none that starts the job", p.Account)
	}
	return checkProgram(p.Executable, p.Cwd, p.Files, p.TimeoutSeconds)
}

func (p *Preparation) checkFiles(args []string, trusted uint32) (Target, error) {
	return checkProgramFiles(p.Executable, p.Cwd, p.Files, args, trusted)
}

func plans(args []Arg) (n int) {
	for _, a := range args {
		if a.SavedPlan {
			n++
		}
	}
	return n
}

// fill are the arguments with inputs that checkInputs allowed. Without a path for the saved
// plan, that argument is left out.
func fill(args []Arg, inputs map[string]string, plan string) []string {
	filled := []string{}
	for _, a := range args {
		switch {
		case a.Input != "":
			filled = append(filled, inputs[a.Input])
		case !a.SavedPlan:
			filled = append(filled, a.Fixed)
		case plan != "":
			filled = append(filled, plan)
		}
	}
	return filled
}

// checkProgram is what holds for the job's program and for that of its preparation.
func checkProgram(executable, cwd string, files []string, seconds uint64) error {
	if seconds == 0 || seconds > maxTimeout {
		return fmt.Errorf("timeout_seconds must be between 1 and %d", maxTimeout)
	}
	for _, path := range append([]string{executable, cwd}, files...) {
		if !strings.HasPrefix(path, "/") {
			return fmt.Errorf("%s must be an absolute path", path)
		}
	}
	return nil
}

// checkProgramFiles checks that only root can change what a run uses: the program, what its
// #! line starts, the folder, the listed files, each file or folder that an argument names,
// and the folders programs are looked up in.
func checkProgramFiles(executable, cwd string, files, args []string, trusted uint32) (none Target, err error) {
	check := func(path string) (string, error) {
		real, err := trustedPath(path, trusted)
		if err != nil {
			return "", onlyRoot(err)
		}
		return real, nil
	}
	for dir := range strings.SplitSeq(securePath, ":") {
		if exists(dir) {
			if _, err := check(dir); err != nil {
				return none, err
			}
		}
	}
	if cwd, err = check(cwd); err != nil {
		return none, err
	}
	for _, file := range files {
		real, err := check(file)
		if err != nil {
			return none, err
		}
		// A folder would say nothing about the files in it.
		if m, err := stat(real); err != nil || !isFile(m) {
			return none, fmt.Errorf("%s is not a regular file", file)
		}
	}
	program, err := check(executable)
	if err != nil {
		return none, err
	}
	// The kernel follows a few of these too.
	for range 5 {
		line, err := firstLine(program)
		if err != nil {
			return none, err
		}
		if line == "" {
			break
		}
		// env itself, and then what it finds.
		if named := strings.Fields(strings.TrimPrefix(line, "#!")); len(named) == 0 {
			return none, fmt.Errorf("%s: its #! line names no program", program)
		} else if _, err := check(named[0]); err != nil {
			return none, err
		}
		next, _, err := interpreter(line)
		if err != nil {
			return none, fmt.Errorf("%s: %w", program, err)
		}
		if program, err = check(next); err != nil {
			return none, err
		}
	}
	for _, a := range args {
		if why := changeableFile(a, cwd, trusted); why != "" {
			return none, onlyRoot(errors.New(why))
		}
	}
	return newTarget(executable, cwd, trusted)
}

// firstLine is the #! line of a script. "" for other programs.
func firstLine(program string) (string, error) {
	// An agent may have named it, and merely opening a device such as /dev/watchdog does
	// something, while a FIFO would block.
	m, err := stat(program)
	if err != nil {
		return "", at(program, err)
	}
	if !isFile(m) {
		return "", fmt.Errorf("%s: not a regular file", program)
	}
	f, err := openNoWait(program, 0)
	if err != nil {
		return "", at(program, err)
	}
	defer f.Close()
	head, err := io.ReadAll(io.LimitReader(f, 512))
	if err != nil {
		return "", at(program, err)
	}
	if !strings.HasPrefix(string(head), "#!") {
		return "", nil
	}
	line, _, _ := strings.Cut(string(head), "\n")
	if !utf8.ValidString(line) {
		return "", fmt.Errorf("%s: its #! line is not valid UTF-8", program)
	}
	return line, nil
}

// loadedJob is a job file as it is on disk now.
type loadedJob struct {
	*Definition
	sha256 string
	// version differs after each installation, even of the same text.
	version string
}

func jobPath(dir, name string) string { return join(dir, name+".toml") }

// loadJob reads the file of the job name, which only root may be able to change.
func loadJob(dir, name string, trusted uint32) (*loadedJob, error) {
	path, err := trustedPath(jobPath(dir, name), trusted)
	if err != nil {
		return nil, err
	}
	text, version, err := readJobFile(path)
	if err != nil {
		return nil, err
	}
	d, err := parseDefinition(text)
	if err != nil {
		return nil, err
	}
	if d.Name != name {
		return nil, fmt.Errorf("the file %s.toml has the job %s", name, d.Name)
	}
	sum := sha([]byte(text))
	return &loadedJob{d, sum, sum + ":" + version}, nil
}

// readJobFile returns the text, and what tells one installation from the next.
func readJobFile(path string) (text, version string, err error) {
	f, err := openNoWait(path, 0)
	if err != nil {
		return "", "", at(path, err)
	}
	defer f.Close()
	m, err := fstat(f)
	if err != nil {
		return "", "", at(path, err)
	}
	if !isFile(m) {
		return "", "", fmt.Errorf("%s: not a regular file", path)
	}
	data, err := io.ReadAll(io.LimitReader(f, maxScript+1))
	switch {
	case err != nil:
		return "", "", at(path, err)
	case len(data) > maxScript:
		return "", "", fmt.Errorf("%s: larger than 1 MiB", path)
	case !utf8.Valid(data):
		return "", "", fmt.Errorf("%s: not valid UTF-8", path)
	}
	// Without the device number: on Btrfs it can change when the machine starts.
	return string(data), fmt.Sprintf("%d:%d.%d", m.Ino, m.Ctim.Sec, m.Ctim.Nsec), nil
}

// JobNames are the names of all job files. No folder means no jobs.
func JobNames(dir string) (names []string, err error) {
	entries, err := os.ReadDir(dir)
	if err != nil && !missing(err) {
		return nil, at(dir, err)
	}
	for _, e := range entries {
		if name, ok := strings.CutSuffix(e.Name(), ".toml"); ok && validJobName(name) {
			names = append(names, name)
		}
	}
	slices.Sort(names)
	return names, nil
}

// CheckJobFile reads a job file from anywhere and checks everything but its inputs. This may
// take a while with large folders. It returns the job and its text.
func CheckJobFile(file string, trusted uint32) (*Definition, string, error) {
	text, _, err := readJobFile(file)
	if err != nil {
		return nil, "", err
	}
	d, _, err := checkDefinition(text, trusted)
	if err != nil {
		return nil, "", err
	}
	return d, text, checkFolders(d.Folders, trusted)
}

// CheckInstalledJob does the same for one that is installed.
func CheckInstalledJob(dir, name string, trusted uint32) (*Definition, error) {
	if _, err := loadJob(dir, name, trusted); err != nil {
		return nil, err
	}
	d, _, err := CheckJobFile(jobPath(dir, name), trusted)
	return d, err
}

// InstallJob adds a job that CheckJobFile returned with its text, or replaces the one of the
// same name.
func InstallJob(d *Definition, text, dir string, trusted uint32) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return at(dir, err)
	}
	if _, err := trustedPath(dir, trusted); err != nil {
		return err
	}
	path := jobPath(dir, d.Name)
	if err := writeAtomic(path, []byte(text), 0o644); err != nil {
		return at(path, err)
	}
	return nil
}

// RemoveJob removes the job's file.
func RemoveJob(name, dir string) error {
	if !validJobName(name) {
		return errors.New("that is not a job's name")
	}
	if err := os.Remove(jobPath(dir, name)); err != nil {
		return at(jobPath(dir, name), err)
	}
	return nil
}
