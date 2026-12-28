// SPDX-License-Identifier: Apache-2.0
//! Finds commands that power off, restart or suspend the machine, so that an
//! admin is told before approving one.
//!
//! This is a hint for the admin, not a security boundary: a program can do the
//! same in many other ways. When options are unclear, it warns.

use std::path::Path;

use crate::command::{hidden, one_line};

/// How much of a command a warning shows.
const MAX_SHOWN: usize = 100;
/// How many words of one command in a script are looked at.
const MAX_WORDS: usize = 256;
/// How deep `sh -c "sh -c '...'"` is followed.
const MAX_DEPTH: usize = 3;

const OFF: &str = "powers off the machine";
const REBOOT: &str = "restarts the machine";
const HALT: &str = "halts the machine";
const SUSPEND: &str = "puts the machine to sleep (suspend)";
const HIBERNATE: &str = "puts the machine to sleep and powers it off (hibernate)";
const HYBRID: &str = "puts the machine to sleep (hybrid sleep)";
const THEN_HIBERNATE: &str = "puts the machine to sleep (suspend, then hibernate)";
const SOFT_REBOOT: &str = "restarts everything on the machine but its kernel (soft reboot)";
const KEXEC: &str = "restarts the machine into another kernel (kexec)";
const KEXEC_LOAD: &str = "changes the kernel that the machine can restart into (kexec)";

/// Commands that only start the one named in their arguments.
const WRAPPERS: &[&str] = &[
    "sudo",
    "su",
    "doas",
    "pkexec",
    "run0",
    "runuser",
    "setpriv",
    "env",
    "nohup",
    "setsid",
    "timeout",
    "nice",
    "ionice",
    "chrt",
    "taskset",
    "stdbuf",
    "time",
    "flock",
    "watch",
    "xargs",
    "systemd-run",
    "systemd-inhibit",
    "chroot",
    "unshare",
    "nsenter",
    "busybox",
    "toybox",
];
/// Commands that take shell code in their arguments.
const RUN_CODE: &[&str] = &[
    "sh", "bash", "dash", "zsh", "ksh", "mksh", "ash", "fish", "su", "runuser", "eval", "trap",
    "ssh", "watch", "flock",
];
/// Words of the shell that a command can follow.
const KEYWORDS: &[&str] = &[
    "if", "then", "else", "elif", "while", "until", "do", "!", "exec", "command", "builtin", "{",
];

/// What to say about a program with these arguments.
pub fn warning(program: &str, args: &[String]) -> Option<String> {
    let does = effect(program, args)?;
    Some(format!("This command {does}: {}", shown(program, args)))
}

/// What to say about a script. Best effort: it looks for the commands by name.
/// Each effect is named once, with the first command that has it.
pub fn script_warnings(script: &str, shell: bool) -> Vec<String> {
    let mut found = Vec::new();
    if shell {
        scan(script, 0, &mut found);
    } else {
        scan(&literals(script), 0, &mut found);
    }
    found
        .into_iter()
        .map(|(does, command)| {
            format!("The script seems to contain a command that {does}: {command}")
        })
        .collect()
}

/// The command, short and with nothing in it that doesn't show.
fn shown(program: &str, args: &[String]) -> String {
    let mut argv = vec![program.to_owned()];
    argv.extend(args.iter().take(MAX_WORDS).cloned());
    let line = one_line(&argv);
    let mut text: String = line
        .chars()
        .take(MAX_SHOWN)
        .map(|c| if hidden(c) { '\u{fffd}' } else { c })
        .collect();
    if line.chars().nth(MAX_SHOWN).is_some() {
        text.push('…');
    }
    format!("`{text}`")
}

fn base_name(program: &str) -> &str {
    Path::new(program)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(program)
}

/// What the command does to the machine's power, if anything.
fn effect(program: &str, args: &[String]) -> Option<String> {
    let fixed = match base_name(program) {
        "rtcwake" => return rtcwake(args),
        "shutdown" => shutdown(args),
        "poweroff" => halt_reboot(args, OFF),
        "reboot" => halt_reboot(args, REBOOT),
        "halt" => halt_reboot(args, HALT),
        "kexec" => kexec(args),
        "init" | "telinit" => init(args),
        "systemctl" => systemctl(args),
        "loginctl" => {
            let line = Line::read(args, "HMPnops", LOGINCTL_VALUES);
            line.plain.first().and_then(|verb| power_verb(verb))
        }
        _ => None,
    };
    fixed.map(str::to_owned)
}

/// Arguments, split the way getopt does.
struct Line<'a> {
    /// Options without their dashes, with the value if they take one.
    options: Vec<(&'a str, Option<&'a str>)>,
    plain: Vec<&'a str>,
}

impl<'a> Line<'a> {
    /// `short` and `long` are the options that take a value. A long one may be
    /// shortened, as getopt allows.
    fn read(args: &'a [String], short: &str, long: &[&'static str]) -> Self {
        let (mut options, mut plain) = (Vec::new(), Vec::new());
        let mut args = args.iter().map(String::as_str);
        while let Some(arg) = args.next() {
            if arg == "--" {
                plain.extend(args.by_ref());
            } else if let Some(option) = arg.strip_prefix("--") {
                let (name, value) = match option.split_once('=') {
                    Some((name, value)) => (name, Some(value)),
                    None => (option, None),
                };
                match long.iter().find(|l| l.starts_with(name)) {
                    Some(full) => options.push((*full, value.or_else(|| args.next()))),
                    None => options.push((name, value)),
                }
            } else if let Some(cluster) = arg.strip_prefix('-').filter(|c| !c.is_empty()) {
                for (at, c) in cluster.char_indices() {
                    let (name, rest) = cluster[at..].split_at(c.len_utf8());
                    if short.contains(c) {
                        let value = Some(rest).filter(|r| !r.is_empty());
                        options.push((name, value.or_else(|| args.next())));
                        break;
                    }
                    options.push((name, None));
                }
            } else {
                plain.push(arg);
            }
        }
        Self { options, plain }
    }

    fn has(&self, names: &[&str]) -> bool {
        self.options.iter().any(|(name, _)| names.contains(name))
    }

    /// The last value counts.
    fn value(&self, names: &[&str]) -> Option<&'a str> {
        let mut options = self.options.iter().rev();
        options.find(|(name, _)| names.contains(name))?.1
    }
}

fn rtcwake(args: &[String]) -> Option<String> {
    let long = ["mode", "seconds", "time", "date", "device", "adjfile"];
    let line = Line::read(args, "mstdA", &long);
    if line.has(&["n", "dry-run", "h", "help", "V", "version", "list-modes"]) {
        return None;
    }
    let does = match line.value(&["m", "mode"]) {
        // These only set, show or clear the alarm, or wait for it.
        Some("no" | "on" | "show" | "disable") => return None,
        Some("off") => OFF,
        Some("disk") => HIBERNATE,
        Some("mem" | "standby" | "freeze") | None => SUSPEND,
        Some(_) => "can power off the machine or put it to sleep",
    };
    Some(format!("{does} and sets an alarm to wake it"))
}

fn shutdown(args: &[String]) -> Option<&'static str> {
    let line = Line::read(args, "t", &[]);
    // -c cancels a shutdown, and -k only sends the message about one.
    if line.has(&["c", "k", "show", "help"]) {
        None
    } else if line.has(&["r", "reboot"]) {
        Some(REBOOT)
    } else if line.has(&["H", "halt"]) {
        Some(HALT)
    } else {
        Some(OFF)
    }
}

/// `halt`, `poweroff` and `reboot` take the same options.
fn halt_reboot(args: &[String], usual: &'static str) -> Option<&'static str> {
    let line = Line::read(args, "", &[]);
    // -w only writes to the log.
    if line.has(&["w", "wtmp-only", "help"]) {
        None
    } else if line.has(&["p", "poweroff"]) {
        Some(OFF)
    } else if line.has(&["reboot"]) {
        Some(REBOOT)
    } else if line.has(&["halt"]) {
        Some(HALT)
    } else {
        Some(usual)
    }
}

fn kexec(args: &[String]) -> Option<&'static str> {
    let line = Line::read(args, "", &[]);
    if line.has(&["e", "exec"]) {
        Some(KEXEC)
    } else if line.has(&["h", "help", "v", "version", "S", "status"]) {
        None
    } else if line.has(&["l", "load", "p", "load-panic", "u", "unload"]) {
        Some(KEXEC_LOAD)
    } else {
        Some(KEXEC)
    }
}

fn init(args: &[String]) -> Option<&'static str> {
    match *Line::read(args, "te", &[]).plain.first()? {
        "0" => Some(OFF),
        "6" => Some(REBOOT),
        _ => None,
    }
}

const LOGINCTL_VALUES: &[&str] = &[
    "host",
    "machine",
    "property",
    "signal",
    "kill-whom",
    "lines",
    "output",
];
const SYSTEMCTL_VALUES: &[&str] = &[
    "host",
    "machine",
    "property",
    "signal",
    "kill-whom",
    "kill-value",
    "lines",
    "output",
    "type",
    "state",
    "job-mode",
    "root",
    "image",
    "image-policy",
    "when",
    "message",
    "what",
    "preset-mode",
    "check-inhibitors",
    "reboot-argument",
    "boot-loader-menu",
    "boot-loader-entry",
    "timestamp",
    "drop-in",
];

fn systemctl(args: &[String]) -> Option<&'static str> {
    let line = Line::read(args, "HMPnopst", SYSTEMCTL_VALUES);
    if line.has(&["dry-run", "help", "h"])
        || matches!(line.value(&["when"]), Some("cancel" | "show"))
    {
        return None;
    }
    let (verb, units) = line.plain.split_first()?;
    if !matches!(*verb, "start" | "restart" | "reload-or-restart" | "isolate") {
        return power_verb(verb);
    }
    units.iter().find_map(|unit| {
        if let Some(name) = unit
            .strip_prefix("systemd-")
            .and_then(|u| u.strip_suffix(".service"))
        {
            return power_verb(name);
        }
        // `isolate` adds .target itself.
        let name = match unit.strip_suffix(".target") {
            Some(name) => name,
            None if *verb == "isolate" => unit,
            None => return None,
        };
        match name {
            "runlevel0" => Some(OFF),
            "runlevel6" | "ctrl-alt-del" => Some(REBOOT),
            _ => power_verb(name),
        }
    })
}

fn power_verb(verb: &str) -> Option<&'static str> {
    Some(match verb {
        "poweroff" => OFF,
        "reboot" => REBOOT,
        "halt" => HALT,
        "kexec" => KEXEC,
        "soft-reboot" => SOFT_REBOOT,
        "suspend" | "sleep" => SUSPEND,
        "hibernate" => HIBERNATE,
        "hybrid-sleep" => HYBRID,
        "suspend-then-hibernate" => THEN_HIBERNATE,
        _ => return None,
    })
}

/// What was found so far: each effect, and the command that has it.
type Found = Vec<(String, String)>;

fn scan(code: &str, depth: usize, found: &mut Found) {
    for words in commands(code) {
        check_words(&words, depth, found);
    }
}

fn check_words(words: &[String], depth: usize, found: &mut Found) {
    let assignment = |w: &str| {
        w.split_once('=').is_some_and(|(name, _)| {
            !name.is_empty() && name.chars().all(|c| c == '_' || c.is_ascii_alphanumeric())
        })
    };
    let Some(start) = words
        .iter()
        .position(|w| !KEYWORDS.contains(&w.as_str()) && !assignment(w))
    else {
        return;
    };
    let (program, args) = (&words[start], &words[start + 1..]);
    let mut add = |program: &str, args: &[String]| {
        let Some(does) = effect(program, args) else {
            return false;
        };
        if !found.iter().any(|(known, _)| *known == does) {
            found.push((does, shown(program, args)));
        }
        true
    };
    if add(program, args) {
        return;
    }
    let name = base_name(program);
    if WRAPPERS.contains(&name) {
        // Which words belong to the wrapper isn't known, so any may be the command.
        for (at, word) in args.iter().enumerate() {
            if add(word, &args[at + 1..]) {
                return;
            }
            if RUN_CODE.contains(&base_name(word)) && depth < MAX_DEPTH {
                return check_words(&args[at..], depth + 1, found);
            }
        }
    }
    if RUN_CODE.contains(&name) && depth < MAX_DEPTH {
        for word in args {
            scan(word, depth + 1, found);
        }
    }
}

/// The commands of shell code, each as its words without quotes.
fn commands(code: &str) -> Vec<Vec<String>> {
    let mut all = Vec::new();
    let mut words: Vec<String> = Vec::new();
    let mut word: Option<String> = None;
    let mut quote = None;
    let mut chars = code.chars().peekable();
    while let Some(c) = chars.next() {
        match (quote, c) {
            (Some(q), _) if c == q => quote = None,
            (Some('\''), _) => word.get_or_insert_default().push(c),
            (_, '\\') => match chars.next() {
                Some('\n') | None => {}
                Some(next) => word.get_or_insert_default().push(next),
            },
            (Some(_), _) => word.get_or_insert_default().push(c),
            (None, '\'' | '"') => {
                quote = Some(c);
                word.get_or_insert_default();
            }
            (None, '#') if word.is_none() => while chars.next_if(|c| *c != '\n').is_some() {},
            (None, ' ' | '\t' | '\r') => words.extend(word.take()),
            (None, '\n' | ';' | '&' | '|' | '(' | ')' | '`') => {
                words.extend(word.take());
                all.push(std::mem::take(&mut words));
            }
            (None, '<' | '>') => words.extend(word.take()),
            (None, _) => word.get_or_insert_default().push(c),
        }
    }
    words.extend(word);
    all.push(words);
    all.retain(|words| !words.is_empty());
    for words in &mut all {
        words.truncate(MAX_WORDS);
    }
    all
}

/// The texts in quotes of another language, such as Python, as shell code: a
/// line for each, or for each list of them, as in `["rtcwake", "-m", "off"]`.
fn literals(code: &str) -> String {
    let mut found = String::new();
    for line in code.lines() {
        let mut rest = line;
        while let Some(start) = rest.find(['\'', '"']) {
            let (between, quoted) = rest.split_at(start);
            let in_list = between.chars().all(|c| c == ',' || c.is_whitespace());
            found.push(if in_list { ' ' } else { '\n' });
            let quote = &quoted[..1];
            let Some((text, after)) = quoted[1..].split_once(quote) else {
                break;
            };
            found.push_str(text);
            rest = after;
        }
        found.push('\n');
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    fn warn(line: &str) -> String {
        let words: Vec<String> = line.split(' ').map(str::to_owned).collect();
        warning(&words[0], &words[1..]).unwrap_or_default()
    }

    fn check(cases: &[(&str, &str)]) {
        for (line, does) in cases {
            let text = warn(line);
            assert!(text.contains(does), "{line}: {text:?}");
            assert!(text.ends_with(&format!(": `{line}`")), "{line}: {text:?}");
        }
    }

    fn check_silent(lines: &[&str]) {
        for line in lines {
            assert_eq!(warn(line), "", "{line}");
        }
    }

    #[test]
    fn rtcwake_goes_by_its_mode() {
        check(&[
            ("rtcwake -m off -s 60", OFF),
            ("/usr/bin/rtcwake -s 60 -moff", OFF),
            ("rtcwake -um off -s 60", OFF),
            ("rtcwake --mode=off -s 60", OFF),
            ("rtcwake --mode off -s 60", OFF),
            ("rtcwake --mo off -s 60", OFF),
            ("rtcwake -m no -m off -s 60", OFF),
            ("rtcwake -m disk -s 60", HIBERNATE),
            ("rtcwake -m mem", SUSPEND),
            ("rtcwake -m standby -s 60", SUSPEND),
            ("rtcwake -m freeze -s 60", SUSPEND),
            ("rtcwake -s 60", SUSPEND),
            ("rtcwake -m new-mode -s 60", "can power off"),
        ]);
        check_silent(&[
            "rtcwake -m show",
            "rtcwake -m no -s 60",
            "rtcwake -m on -s 60",
            "rtcwake --mode=disable",
            "rtcwake -m off -m show",
            "rtcwake -n -m off -s 60",
            "rtcwake --list-modes",
        ]);
    }

    #[test]
    fn shutdown_and_its_relatives() {
        check(&[
            ("shutdown", OFF),
            ("shutdown -h now", OFF),
            ("shutdown -r +5", REBOOT),
            ("shutdown -hr now", REBOOT),
            ("shutdown -H now", HALT),
            ("poweroff", OFF),
            ("poweroff --reboot", REBOOT),
            ("reboot", REBOOT),
            ("/sbin/reboot -f", REBOOT),
            ("reboot -p", OFF),
            ("halt", HALT),
            ("kexec -e", KEXEC),
            ("kexec -l /boot/vmlinuz", KEXEC_LOAD),
            ("init 0", OFF),
            ("init 6", REBOOT),
            ("telinit 0", OFF),
            ("telinit -t 5 6", REBOOT),
        ]);
        check_silent(&[
            "shutdown -c",
            "shutdown -k now",
            "shutdown --show",
            "reboot -w",
            "poweroff --help",
            "kexec --status",
            "init 3",
            "telinit q",
            "true reboot",
        ]);
    }

    #[test]
    fn systemctl_and_loginctl() {
        check(&[
            ("systemctl poweroff", OFF),
            ("systemctl reboot", REBOOT),
            ("systemctl -i --no-wall reboot", REBOOT),
            ("systemctl --when=+1h reboot", REBOOT),
            ("systemctl halt", HALT),
            ("systemctl suspend", SUSPEND),
            ("systemctl hibernate", HIBERNATE),
            ("systemctl hybrid-sleep", HYBRID),
            ("systemctl suspend-then-hibernate", THEN_HIBERNATE),
            ("systemctl kexec", KEXEC),
            ("systemctl soft-reboot", SOFT_REBOOT),
            ("systemctl start poweroff.target", OFF),
            ("systemctl isolate reboot", REBOOT),
            ("systemctl start systemd-suspend.service", SUSPEND),
            ("loginctl poweroff", OFF),
            ("loginctl suspend", SUSPEND),
        ]);
        check_silent(&[
            "systemctl",
            "systemctl restart nginx",
            "systemctl start reboot",
            "systemctl status reboot.target",
            "systemctl -t reboot list-units",
            "systemctl --dry-run reboot",
            "systemctl --when=cancel reboot",
            "loginctl list-sessions",
        ]);
    }

    #[test]
    fn the_command_is_shown_short_and_visibly() {
        let args = ["now".to_owned(), format!("a\n\u{202e}{}", "x".repeat(500))];
        let text = warning("shutdown", &args).unwrap();
        assert!(!text.chars().any(hidden), "{text}");
        assert!(text.chars().count() < 200 && text.ends_with("…`"), "{text}");
    }

    #[test]
    fn finds_commands_in_shell_scripts() {
        for (code, does) in [
            ("rtcwake -m off -s 60", OFF),
            ("sync && /usr/sbin/rtcwake \\\n  -m off -s 60", OFF),
            ("if true; then poweroff; fi", OFF),
            ("LANG=C sudo -n reboot", REBOOT),
            ("(sleep 5; shutdown -r now) &", REBOOT),
            ("timeout 5 systemctl 'reboot'", REBOOT),
            ("bash -c 'sync; systemctl poweroff'", OFF),
            ("sudo sh -c \"rtcwake -m mem -s 5\"", SUSPEND),
            ("trap 'reboot' EXIT", REBOOT),
            ("x=$(poweroff)", OFF),
        ] {
            let found = script_warnings(&format!("#!/bin/sh\n{code}\n"), true);
            assert_eq!(found.len(), 1, "{code}: {found:?}");
            assert!(found[0].contains(does), "{code}: {found:?}");
        }
        for code in [
            "# reboot",
            "echo reboot",
            "echo 'now; reboot'",
            "rtcwake -m show",
            "systemctl status reboot.target",
            "grep shutdown /var/log/syslog",
            "reboot_needed=1",
            "ls /sbin/reboot",
        ] {
            let found = script_warnings(&format!("#!/bin/sh\n{code}\n"), true);
            assert!(found.is_empty(), "{code}: {found:?}");
        }
    }

    #[test]
    fn names_each_effect_of_a_script_once() {
        let found = script_warnings("#!/bin/sh\nreboot\nreboot -f\nrtcwake -m off -s 9\n", true);
        assert_eq!(found.len(), 2, "{found:?}");
        assert!(found[0].ends_with("`reboot`"), "{found:?}");
        assert!(found[1].ends_with("`rtcwake -m off -s 9`"), "{found:?}");
    }

    #[test]
    fn finds_commands_in_other_languages() {
        for code in [
            "subprocess.run([\"rtcwake\", \"-m\", \"off\"])",
            "os.system('sync; poweroff')",
            "run('sh', '-c', 'poweroff')",
        ] {
            let found = script_warnings(code, false);
            assert!(
                found.len() == 1 && found[0].contains(OFF),
                "{code}: {found:?}"
            );
        }
        for code in [
            "pool.shutdown()",
            "reboot = True",
            "print(\"don't reboot\")",
            "é = 'é",
        ] {
            assert!(script_warnings(code, false).is_empty(), "{code}");
        }
    }
}
