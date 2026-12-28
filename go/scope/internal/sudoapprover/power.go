// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"path"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Finds commands that power off, restart or suspend the machine, so that an admin is told
// before approving one. This is a hint for the admin, not a security boundary: a program can
// do the same in many other ways. When options are unclear, it warns.

const (
	maxShown = 100 // How much of a command a warning shows.
	maxWords = 256 // How many words of one command in a script are looked at.
	maxDepth = 3   // How deep `sh -c "sh -c '...'"` is followed.

	powerOff       = "powers off the machine"
	reboots        = "restarts the machine"
	halts          = "halts the machine"
	suspends       = "puts the machine to sleep (suspend)"
	hibernates     = "puts the machine to sleep and powers it off (hibernate)"
	hybridSleeps   = "puts the machine to sleep (hybrid sleep)"
	thenHibernates = "puts the machine to sleep (suspend, then hibernate)"
	softReboots    = "restarts everything on the machine but its kernel (soft reboot)"
	kexecs         = "restarts the machine into another kernel (kexec)"
	kexecLoads     = "changes the kernel that the machine can restart into (kexec)"
)

var (
	// powerWrappers only start the command named in their arguments.
	powerWrappers = strings.Fields(`sudo su doas pkexec run0 runuser setpriv env nohup setsid timeout nice ionice chrt
		taskset stdbuf time flock watch xargs systemd-run systemd-inhibit chroot unshare nsenter busybox toybox`)
	// runCode take shell code in their arguments.
	runCode = strings.Fields("sh bash dash zsh ksh mksh ash fish su runuser eval trap ssh watch flock")
	// keywords of the shell that a command can follow.
	keywords = strings.Fields("if then else elif while until do ! exec command builtin {")

	loginctlValues  = strings.Fields("host machine property signal kill-whom lines output")
	systemctlValues = strings.Fields(`host machine property signal kill-whom kill-value lines output type state job-mode
		root image image-policy when message what preset-mode check-inhibitors reboot-argument boot-loader-menu
		boot-loader-entry timestamp drop-in`)
)

// powerWarning is what to say about a program with these arguments. "": nothing.
func powerWarning(program string, args []string) string {
	does := powerEffect(program, args)
	if does == "" {
		return ""
	}
	return "This command " + does + ": " + shownCommand(program, args)
}

// scriptPowerWarnings is what to say about a script. Best effort: it looks for the commands
// by name. Each effect is named once, with the first command that has it.
func scriptPowerWarnings(script string, shell bool) (warnings []string) {
	if !shell {
		script = literals(script)
	}
	var found powerFound
	found.scan(script, 0)
	for _, f := range found {
		warnings = append(warnings, "The script seems to contain a command that "+f[0]+": "+f[1])
	}
	return warnings
}

// shownCommand is the command, short and with nothing in it that doesn't show.
func shownCommand(program string, args []string) string {
	line := []rune(oneLine(append([]string{program}, args[:min(len(args), maxWords)]...)))
	text := line[:min(len(line), maxShown)]
	for i, c := range text {
		if hidden(c) {
			text[i] = utf8.RuneError
		}
	}
	more := ""
	if len(line) > maxShown {
		more = "…"
	}
	return "`" + string(text) + more + "`"
}

func baseName(program string) string {
	if base := path.Base(program); base != "." && base != "/" && base != ".." {
		return base
	}
	return program
}

// powerEffect is what the command does to the machine's power. "": nothing.
func powerEffect(program string, args []string) string {
	switch baseName(program) {
	case "rtcwake":
		return rtcwake(args)
	case "shutdown":
		l := readOptions(args, "t", nil)
		switch {
		// -c cancels a shutdown, and -k only sends the message about one.
		case l.has("c", "k", "show", "help"):
			return ""
		case l.has("r", "reboot"):
			return reboots
		case l.has("H", "halt"):
			return halts
		}
		return powerOff
	case "poweroff":
		return haltReboot(args, powerOff)
	case "reboot":
		return haltReboot(args, reboots)
	case "halt":
		return haltReboot(args, halts)
	case "kexec":
		l := readOptions(args, "", nil)
		switch {
		case l.has("e", "exec"):
			return kexecs
		case l.has("h", "help", "v", "version", "S", "status"):
			return ""
		case l.has("l", "load", "p", "load-panic", "u", "unload"):
			return kexecLoads
		}
		return kexecs
	case "init", "telinit":
		switch l := readOptions(args, "te", nil); {
		case len(l.plain) == 0:
		case l.plain[0] == "0":
			return powerOff
		case l.plain[0] == "6":
			return reboots
		}
	case "systemctl":
		return systemctl(args)
	case "loginctl":
		if l := readOptions(args, "HMPnops", loginctlValues); len(l.plain) > 0 {
			return powerVerb(l.plain[0])
		}
	}
	return ""
}

// options are arguments, split the way getopt does.
type options struct {
	names  []string // without their dashes
	values []string // of each, "" for none
	plain  []string
}

// readOptions: short and long are the options that take a value. A long one may be
// shortened, as getopt allows.
func readOptions(args []string, short string, long []string) (o options) {
	next := func() (v string) {
		if len(args) > 0 {
			v, args = args[0], args[1:]
		}
		return v
	}
	add := func(name, value string) { o.names, o.values = append(o.names, name), append(o.values, value) }
	for len(args) > 0 {
		arg := next()
		if arg == "--" {
			o.plain = append(o.plain, args...)
			break
		}
		if option, ok := strings.CutPrefix(arg, "--"); ok {
			name, value, given := strings.Cut(option, "=")
			if i := slices.IndexFunc(long, func(l string) bool { return strings.HasPrefix(l, name) }); i >= 0 {
				name = long[i]
				if !given {
					value = next()
				}
			}
			add(name, value)
			continue
		}
		cluster, ok := strings.CutPrefix(arg, "-")
		if !ok || cluster == "" {
			o.plain = append(o.plain, arg)
			continue
		}
		for i, c := range cluster {
			name := string(c)
			if strings.ContainsRune(short, c) {
				value := cluster[i+utf8.RuneLen(c):]
				if value == "" {
					value = next()
				}
				add(name, value)
				break
			}
			add(name, "")
		}
	}
	return o
}

func (o options) has(names ...string) bool {
	return slices.ContainsFunc(o.names, func(n string) bool { return slices.Contains(names, n) })
}

// value: the last one counts.
func (o options) value(names ...string) string {
	for i, n := range slices.Backward(o.names) {
		if slices.Contains(names, n) {
			return o.values[i]
		}
	}
	return ""
}

func rtcwake(args []string) string {
	l := readOptions(args, "mstdA", []string{"mode", "seconds", "time", "date", "device", "adjfile"})
	if l.has("n", "dry-run", "h", "help", "V", "version", "list-modes") {
		return ""
	}
	does := "can power off the machine or put it to sleep"
	switch l.value("m", "mode") {
	// These only set, show or clear the alarm, or wait for it.
	case "no", "on", "show", "disable":
		return ""
	case "off":
		does = powerOff
	case "disk":
		does = hibernates
	case "mem", "standby", "freeze", "":
		does = suspends
	}
	return does + " and sets an alarm to wake it"
}

// haltReboot: halt, poweroff and reboot take the same options.
func haltReboot(args []string, usual string) string {
	l := readOptions(args, "", nil)
	switch {
	// -w only writes to the log.
	case l.has("w", "wtmp-only", "help"):
		return ""
	case l.has("p", "poweroff"):
		return powerOff
	case l.has("reboot"):
		return reboots
	case l.has("halt"):
		return halts
	}
	return usual
}

func systemctl(args []string) string {
	l := readOptions(args, "HMPnopst", systemctlValues)
	when := l.value("when")
	if l.has("dry-run", "help", "h") || when == "cancel" || when == "show" || len(l.plain) == 0 {
		return ""
	}
	verb := l.plain[0]
	if !slices.Contains([]string{"start", "restart", "reload-or-restart", "isolate"}, verb) {
		return powerVerb(verb)
	}
	for _, unit := range l.plain[1:] {
		does := ""
		service, isService := strings.CutSuffix(unit, ".service")
		service, isSystemd := strings.CutPrefix(service, "systemd-")
		if isService && isSystemd {
			does = powerVerb(service)
		} else if name, target := strings.CutSuffix(unit, ".target"); target || verb == "isolate" { // which adds .target itself
			switch name {
			case "runlevel0":
				does = powerOff
			case "runlevel6", "ctrl-alt-del":
				does = reboots
			default:
				does = powerVerb(name)
			}
		}
		if does != "" {
			return does
		}
	}
	return ""
}

func powerVerb(verb string) string {
	return map[string]string{
		"poweroff": powerOff, "reboot": reboots, "halt": halts, "kexec": kexecs, "soft-reboot": softReboots,
		"suspend": suspends, "sleep": suspends, "hibernate": hibernates, "hybrid-sleep": hybridSleeps,
		"suspend-then-hibernate": thenHibernates,
	}[verb]
}

// powerFound is what was found so far: each effect, and the command that has it.
type powerFound [][2]string

func (f *powerFound) add(program string, args []string) bool {
	does := powerEffect(program, args)
	if does == "" {
		return false
	}
	if !slices.ContainsFunc(*f, func(known [2]string) bool { return known[0] == does }) {
		*f = append(*f, [2]string{does, shownCommand(program, args)})
	}
	return true
}

func (f *powerFound) scan(code string, depth int) {
	for _, words := range shellCommands(code) {
		f.check(words, depth)
	}
}

func (f *powerFound) check(words []string, depth int) {
	start := slices.IndexFunc(words, func(w string) bool {
		name, _, assigns := strings.Cut(w, "=")
		return !slices.Contains(keywords, w) && !(assigns && name != "" && only(name, "_"))
	})
	if start < 0 {
		return
	}
	program, args := words[start], words[start+1:]
	if f.add(program, args) {
		return
	}
	name := baseName(program)
	if slices.Contains(powerWrappers, name) {
		// Which words belong to the wrapper isn't known, so any may be the command.
		for i, word := range args {
			if f.add(word, args[i+1:]) {
				return
			}
			if slices.Contains(runCode, baseName(word)) && depth < maxDepth {
				f.check(args[i:], depth+1)
				return
			}
		}
	}
	if slices.Contains(runCode, name) && depth < maxDepth {
		for _, word := range args {
			f.scan(word, depth+1)
		}
	}
}

// shellCommands are the commands of shell code, each as its words without quotes.
func shellCommands(code string) (all [][]string) {
	var words []string
	var word []rune
	inWord := false
	push := func(c rune) { word, inWord = append(word, c), true }
	endWord := func() {
		if inWord && len(words) < maxWords {
			words = append(words, string(word))
		}
		word, inWord = nil, false
	}
	endCommand := func() {
		endWord()
		if len(words) > 0 {
			all = append(all, words)
		}
		words = nil
	}
	var quote rune
	chars := []rune(code)
	for i := 0; i < len(chars); i++ {
		c := chars[i]
		switch {
		case quote != 0 && c == quote:
			quote = 0
		case quote == '\'':
			push(c)
		case c == '\\':
			i++
			if i < len(chars) && chars[i] != '\n' {
				push(chars[i])
			}
		case quote != 0:
			push(c)
		case c == '\'' || c == '"':
			quote, inWord = c, true
		case c == '#' && !inWord:
			for i+1 < len(chars) && chars[i+1] != '\n' {
				i++
			}
		case strings.ContainsRune(" \t\r<>", c):
			endWord()
		case strings.ContainsRune("\n;&|()`", c):
			endCommand()
		default:
			push(c)
		}
	}
	endCommand()
	return all
}

// literals are the texts in quotes of another language, such as Python, as shell code: a
// line for each, or for each list of them, as in ["rtcwake", "-m", "off"].
func literals(code string) string {
	var found strings.Builder
	for line := range strings.SplitSeq(code, "\n") {
		for {
			start := strings.IndexAny(line, `'"`)
			if start < 0 {
				break
			}
			inList := strings.IndexFunc(line[:start], func(c rune) bool { return c != ',' && !unicode.IsSpace(c) }) < 0
			if inList {
				found.WriteByte(' ')
			} else {
				found.WriteByte('\n')
			}
			text, after, ok := strings.Cut(line[start+1:], line[start:start+1])
			if !ok {
				break
			}
			found.WriteString(text)
			line = after
		}
		found.WriteByte('\n')
	}
	return found.String()
}
