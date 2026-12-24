//! Installed web browsers: which there are, which is the default, and opening
//! a URL in a chosen one.
//!
//! Games are served at `http://<label>.localhost:<port>`, which Safari can't
//! run, so the user may need another browser than the default. No URL is ever
//! logged or put into an error: it can hold a one-time ticket.
//!
//! The parsing is pure and compiled everywhere; `os` is the thin per-system
//! layer.

use serde::{Deserialize, Serialize};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Browser {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Installed {
    pub browsers: Vec<Browser>,
    pub default_id: Option<String>,
}

/// The installed browsers of the known ones, in table order. Blocking.
pub fn installed() -> Installed {
    let (found, default) = os::scan();
    assemble(&found, default)
}

/// Opens `url` in the installed browser `id`, without waiting for it.
pub fn open_in(id: &str, url: &str) -> Result<(), String> {
    check_url(url)?;
    let name = name_of(id).ok_or("That browser isn't supported.")?;
    os::open(id, name, url)
}

/// Stable id and name of every known browser.
const TABLE: [(&str, &str); 8] = [
    ("chrome", "Google Chrome"),
    ("chromium", "Chromium"),
    ("edge", "Microsoft Edge"),
    ("firefox", "Firefox"),
    ("brave", "Brave"),
    ("vivaldi", "Vivaldi"),
    ("opera", "Opera"),
    ("safari", "Safari"),
];

fn name_of(id: &str) -> Option<&'static str> {
    TABLE.iter().find(|(i, _)| *i == id).map(|(_, name)| *name)
}

/// The list in table order; the default only if it was found too.
fn assemble(found: &[&str], default: Option<&str>) -> Installed {
    Installed {
        browsers: TABLE
            .iter()
            .filter(|(id, _)| found.contains(id))
            .map(|(id, name)| Browser {
                id: (*id).into(),
                name: (*name).into(),
            })
            .collect(),
        default_id: default.filter(|d| found.contains(d)).map(str::to_string),
    }
}

fn check_url(url: &str) -> Result<(), String> {
    let web = url.starts_with("http://") || url.starts_with("https://");
    if !web || url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("That address can't be opened in a browser.".into());
    }
    Ok(())
}

fn not_installed(name: &str) -> String {
    format!("{name} isn't installed.")
}

fn not_started(name: &str) -> String {
    format!("Couldn't start {name}.")
}

/// How long a lookup command may take.
const LOOKUP_TIMEOUT: Duration = Duration::from_secs(3);

/// The standard output of a command that succeeds within `timeout`.
#[cfg_attr(not(any(unix, windows)), allow(dead_code))]
fn output_within(mut command: Command, timeout: Duration) -> Option<Vec<u8>> {
    let deadline = Instant::now() + timeout;
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    // Read on the side: a grandchild may hold the pipe open past the child.
    let (send, receive) = mpsc::channel();
    std::thread::spawn(move || {
        let mut out = Vec::new();
        if stdout.read_to_end(&mut out).is_ok() {
            let _ = send.send(out);
        }
    });
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    receive
        .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .ok()
}

/// Starts a program and leaves it running; a thread reaps it when it ends.
#[cfg_attr(not(any(target_os = "linux", windows)), allow(dead_code))]
fn launch(mut command: Command) -> std::io::Result<()> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    let mut child = command.spawn()?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

// Linux: desktop entries.

/// Desktop file ids, each browser's preferred first.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
const DESKTOP_IDS: [(&str, &str); 23] = [
    ("google-chrome.desktop", "chrome"),
    ("com.google.Chrome.desktop", "chrome"),
    ("chromium.desktop", "chromium"),
    ("chromium-browser.desktop", "chromium"),
    ("chromium_chromium.desktop", "chromium"),
    ("org.chromium.Chromium.desktop", "chromium"),
    ("microsoft-edge.desktop", "edge"),
    ("microsoft-edge-stable.desktop", "edge"),
    ("com.microsoft.Edge.desktop", "edge"),
    ("firefox.desktop", "firefox"),
    ("firefox-esr.desktop", "firefox"),
    ("firefox_firefox.desktop", "firefox"),
    ("org.mozilla.firefox.desktop", "firefox"),
    ("brave-browser.desktop", "brave"),
    ("brave_brave.desktop", "brave"),
    ("com.brave.Browser.desktop", "brave"),
    ("vivaldi-stable.desktop", "vivaldi"),
    ("vivaldi.desktop", "vivaldi"),
    ("com.vivaldi.Vivaldi.desktop", "vivaldi"),
    ("opera.desktop", "opera"),
    ("opera-stable.desktop", "opera"),
    ("opera_opera.desktop", "opera"),
    ("com.opera.Opera.desktop", "opera"),
];

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn browser_of_desktop_id(desktop_id: &str) -> Option<&'static str> {
    DESKTOP_IDS
        .iter()
        .find(|(d, _)| *d == desktop_id)
        .map(|(_, id)| *id)
}

/// The data directories to scan, in order of precedence.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn data_dirs(
    home: Option<&Path>,
    data_home: Option<&str>,
    data_dirs: Option<&str>,
) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    match data_home.filter(|d| d.starts_with('/')) {
        Some(d) => dirs.push(PathBuf::from(d)),
        None => dirs.extend(home.map(|h| h.join(".local/share"))),
    }
    let system = data_dirs
        .filter(|d| !d.is_empty())
        .unwrap_or("/usr/local/share:/usr/share");
    dirs.extend(
        system
            .split(':')
            .filter(|d| d.starts_with('/'))
            .map(PathBuf::from),
    );
    dirs.extend(home.map(|h| h.join(".local/share/flatpak/exports/share")));
    dirs.push("/var/lib/flatpak/exports/share".into());
    // Snap keeps its entries in `<dir>/applications` too.
    dirs.push("/var/lib/snapd/desktop".into());
    dirs
}

/// The `Exec` line of a usable entry: that of the `[Desktop Entry]` group,
/// with the escapes of string values undone.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn desktop_exec(text: &str) -> Option<String> {
    let mut in_entry = false;
    let mut exec = None;
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            in_entry = line == "[Desktop Entry]";
            continue;
        }
        let Some((key, value)) = line.split_once('=').filter(|_| in_entry) else {
            continue;
        };
        match (key.trim_end(), value.trim_start()) {
            ("Hidden", "true") => return None,
            ("Exec", value) => exec = Some(unescape(value)),
            _ => {}
        }
    }
    exec.filter(|e| !e.is_empty())
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn unescape(value: &str) -> String {
    let mut out = String::new();
    let mut chars = value.chars();
    while let Some(c) = chars.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        match chars.next() {
            Some('s') => out.push(' '),
            Some('n') => out.push('\n'),
            Some('t') => out.push('\t'),
            Some('r') => out.push('\r'),
            Some('\\') => out.push('\\'),
            Some(other) => out.extend(['\\', other]),
            None => out.push('\\'),
        }
    }
    out
}

/// Splits an `Exec` value into arguments by the desktop entry quoting rules.
/// `None` for an unterminated quote.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn split_exec(exec: &str) -> Option<Vec<String>> {
    let mut args = Vec::new();
    let mut current: Option<String> = None;
    let mut chars = exec.chars();
    while let Some(c) = chars.next() {
        match c {
            ' ' | '\t' | '\n' => args.extend(current.take()),
            '"' => {
                let arg = current.get_or_insert_with(String::new);
                loop {
                    match chars.next()? {
                        '"' => break,
                        '\\' => match chars.next()? {
                            e @ ('"' | '`' | '$' | '\\') => arg.push(e),
                            other => arg.extend(['\\', other]),
                        },
                        other => arg.push(other),
                    }
                }
            }
            other => current.get_or_insert_with(String::new).push(other),
        }
    }
    args.extend(current);
    Some(args)
}

/// Program and arguments that open `url`: `%u`/`%U` become the URL (appended
/// if there is neither), other field codes are dropped.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn exec_argv(exec: &str, url: &str) -> Option<Vec<String>> {
    let mut argv = Vec::new();
    let mut placed = false;
    for arg in split_exec(exec)? {
        let mut out = String::new();
        let mut dropped = false;
        let mut chars = arg.chars();
        while let Some(c) = chars.next() {
            if c != '%' {
                out.push(c);
                continue;
            }
            match chars.next() {
                Some('%') => out.push('%'),
                Some('u' | 'U') => {
                    out.push_str(url);
                    placed = true;
                }
                _ => dropped = true,
            }
        }
        if !(out.is_empty() && dropped) {
            argv.push(out);
        }
    }
    if argv.first().is_none_or(|program| program.is_empty()) {
        return None;
    }
    if !placed {
        argv.push(url.to_string());
    }
    Some(argv)
}

/// The `Exec` line of `desktop_id`: the first file of that name decides.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn find_exec(dirs: &[PathBuf], desktop_id: &str) -> Option<String> {
    let text = dirs
        .iter()
        .find_map(|dir| std::fs::read(dir.join("applications").join(desktop_id)).ok())?;
    desktop_exec(&String::from_utf8_lossy(&text))
}

/// Browser id and `Exec` line of every usable known entry. The default entry
/// comes first, so that variant is the one opened for its browser.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn scan_desktop(dirs: &[PathBuf], default_entry: Option<&str>) -> Vec<(&'static str, String)> {
    let preferred = DESKTOP_IDS
        .iter()
        .filter(|(d, _)| Some(*d) == default_entry);
    preferred
        .chain(DESKTOP_IDS.iter())
        .filter_map(|(desktop_id, id)| Some((*id, find_exec(dirs, desktop_id)?)))
        .collect()
}

/// What an AppImage adds to the environment must not reach other programs.
/// Returns the variables to change: `None` removes one.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn appimage_env(vars: &[(String, String)]) -> Vec<(String, Option<String>)> {
    const BUNDLE_ONLY: [&str; 5] = ["APPDIR", "APPIMAGE", "ARGV0", "OWD", "GDK_BACKEND"];
    const LOADER: [&str; 8] = [
        "LD_LIBRARY_PATH",
        "LD_PRELOAD",
        "GTK_PATH",
        "GTK_EXE_PREFIX",
        "GTK_DATA_PREFIX",
        "GIO_MODULE_DIR",
        "GIO_EXTRA_MODULES",
        "GDK_PIXBUF_MODULE_FILE",
    ];
    let get = |key: &str| {
        let found = vars.iter().find(|(k, v)| k == key && !v.is_empty());
        found.map(|(_, v)| v.as_str())
    };
    let appdir = get("APPDIR").map(|d| d.trim_end_matches('/'));
    if appdir.is_none() && get("APPIMAGE").is_none() {
        return Vec::new();
    }
    let mut changes = Vec::new();
    for (key, value) in vars {
        if BUNDLE_ONLY.contains(&key.as_str()) {
            changes.push((key.clone(), None));
        } else if let Some(appdir) = appdir.filter(|d| !d.is_empty()) {
            // Drop only the bundle's entries, keeping what the user had.
            let inside = |part: &str| {
                part.strip_prefix(appdir)
                    .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
            };
            if value.split(':').any(inside) {
                let kept: Vec<&str> = value
                    .split(':')
                    .filter(|p| !p.is_empty() && !inside(p))
                    .collect();
                let kept = (!kept.is_empty()).then(|| kept.join(":"));
                changes.push((key.clone(), kept));
            }
        } else if LOADER.contains(&key.as_str()) {
            changes.push((key.clone(), None));
        }
    }
    changes
}

// macOS: bundle ids and LaunchServices.

/// Browser id, bundle id and application file name.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const MAC_APPS: [(&str, &str, &str); 8] = [
    ("chrome", "com.google.Chrome", "Google Chrome.app"),
    ("chromium", "org.chromium.Chromium", "Chromium.app"),
    ("edge", "com.microsoft.edgemac", "Microsoft Edge.app"),
    ("firefox", "org.mozilla.firefox", "Firefox.app"),
    ("brave", "com.brave.Browser", "Brave Browser.app"),
    ("vivaldi", "com.vivaldi.Vivaldi", "Vivaldi.app"),
    ("opera", "com.operasoftware.Opera", "Opera.app"),
    ("safari", "com.apple.Safari", "Safari.app"),
];

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn browser_of_bundle_id(bundle_id: &str) -> Option<&'static str> {
    MAC_APPS
        .iter()
        .find(|(_, b, _)| b.eq_ignore_ascii_case(bundle_id))
        .map(|(id, _, _)| *id)
}

/// The default browser from the `LSHandlers` array as JSON. Without an `http`
/// entry it is Safari.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn default_from_handlers(json: &[u8]) -> Option<&'static str> {
    let handlers: Vec<serde_json::Value> = serde_json::from_slice(json).ok()?;
    let http = handlers.iter().find(|h| {
        h["LSHandlerURLScheme"]
            .as_str()
            .is_some_and(|s| s.eq_ignore_ascii_case("http"))
    });
    match http {
        Some(handler) => browser_of_bundle_id(handler["LSHandlerRoleAll"].as_str()?),
        None => Some("safari"),
    }
}

// Windows: the registry, read through `reg.exe`.

#[cfg_attr(not(windows), allow(dead_code))]
const WINDOWS_EXES: [(&str, &str); 6] = [
    ("chrome", "chrome.exe"),
    ("edge", "msedge.exe"),
    ("firefox", "firefox.exe"),
    ("brave", "brave.exe"),
    ("vivaldi", "vivaldi.exe"),
    ("opera", "opera.exe"),
];

#[cfg_attr(not(windows), allow(dead_code))]
fn browser_of_prog_id(prog_id: &str) -> Option<&'static str> {
    const PREFIXES: [(&str, &str); 7] = [
        ("ChromeHTML", "chrome"),
        ("ChromiumHTM", "chromium"),
        ("MSEdgeHTM", "edge"),
        ("FirefoxURL", "firefox"),
        ("BraveHTML", "brave"),
        ("VivaldiHTM", "vivaldi"),
        ("Opera", "opera"),
    ];
    PREFIXES
        .iter()
        .find(|(prefix, _)| prog_id.starts_with(prefix))
        .map(|(_, id)| *id)
}

/// The one string value in the output of `reg query` with `/v` or `/ve`, and
/// whether it has variables to expand. The name of the default value is
/// translated, so only the type is looked for.
#[cfg_attr(not(windows), allow(dead_code))]
fn reg_value(output: &str) -> Option<(String, bool)> {
    output
        .lines()
        .filter(|line| line.starts_with("    "))
        .find_map(|line| {
            [("REG_SZ", false), ("REG_EXPAND_SZ", true)]
                .into_iter()
                .find_map(|(kind, expand)| {
                    let (_, value) = line.split_once(&format!("    {kind}    "))?;
                    let value = value.trim();
                    (!value.is_empty()).then(|| (value.to_string(), expand))
                })
        })
}

/// Expands `%NAME%`; unknown names stay as they are.
#[cfg_attr(not(windows), allow(dead_code))]
fn expand_vars(value: &str, lookup: impl Fn(&str) -> Option<String>) -> String {
    let mut out = String::new();
    let mut rest = value;
    while let Some((before, after)) = rest.split_once('%') {
        out.push_str(before);
        let Some((name, tail)) = after.split_once('%') else {
            out.push('%');
            rest = after;
            break;
        };
        match lookup(name) {
            Some(found) => {
                out.push_str(&found);
                rest = tail;
            }
            None => {
                out.push('%');
                out.push_str(name);
                rest = &after[name.len()..];
            }
        }
    }
    out.push_str(rest);
    out
}

#[cfg(target_os = "linux")]
mod os {
    use super::*;

    fn clean(command: &mut Command) {
        let vars: Vec<(String, String)> = std::env::vars_os()
            .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
            .collect();
        for (key, value) in appimage_env(&vars) {
            match value {
                Some(value) => command.env(key, value),
                None => command.env_remove(key),
            };
        }
    }

    /// The desktop id of the default browser.
    fn default_entry() -> Option<String> {
        let mut command = Command::new("xdg-settings");
        command.args(["get", "default-web-browser"]);
        clean(&mut command);
        let out = output_within(command, LOOKUP_TIMEOUT)?;
        Some(String::from_utf8(out).ok()?.trim().to_string())
    }

    fn entries(default: Option<&str>) -> Vec<(&'static str, String)> {
        let var = |name: &str| std::env::var(name).ok();
        let home = std::env::var_os("HOME").map(PathBuf::from);
        let dirs = data_dirs(
            home.as_deref(),
            var("XDG_DATA_HOME").as_deref(),
            var("XDG_DATA_DIRS").as_deref(),
        );
        scan_desktop(&dirs, default)
    }

    pub fn scan() -> (Vec<&'static str>, Option<&'static str>) {
        let default = default_entry();
        let found = entries(default.as_deref()).iter().map(|e| e.0).collect();
        (found, default.as_deref().and_then(browser_of_desktop_id))
    }

    pub fn open(id: &str, name: &str, url: &str) -> Result<(), String> {
        let (_, exec) = entries(default_entry().as_deref())
            .into_iter()
            .find(|(found, _)| *found == id)
            .ok_or_else(|| not_installed(name))?;
        let argv = exec_argv(&exec, url).ok_or_else(|| not_started(name))?;
        let mut command = Command::new(&argv[0]);
        command.args(&argv[1..]);
        clean(&mut command);
        launch(command).map_err(|_| not_started(name))
    }
}

#[cfg(target_os = "macos")]
mod os {
    use super::*;

    fn is_installed(id: &str, app: &str) -> bool {
        let mut dirs = vec![PathBuf::from("/Applications")];
        if id == "safari" {
            dirs.push("/System/Cryptexes/App/System/Applications".into());
        } else if let Some(home) = std::env::var_os("HOME") {
            dirs.push(PathBuf::from(home).join("Applications"));
        }
        dirs.iter().any(|dir| dir.join(app).is_dir())
    }

    fn default_browser() -> Option<&'static str> {
        let file = PathBuf::from(std::env::var_os("HOME")?).join(
            "Library/Preferences/com.apple.LaunchServices/com.apple.launchservices.secure.plist",
        );
        // No file: nothing was ever chosen.
        if !file.try_exists().ok()? {
            return Some("safari");
        }
        let mut command = Command::new("/usr/bin/plutil");
        command
            .args(["-extract", "LSHandlers", "json", "-o", "-"])
            .arg(file);
        default_from_handlers(&output_within(command, LOOKUP_TIMEOUT)?)
    }

    pub fn scan() -> (Vec<&'static str>, Option<&'static str>) {
        let found = MAC_APPS
            .iter()
            .filter(|(id, _, app)| is_installed(id, app))
            .map(|(id, _, _)| *id)
            .collect();
        (found, default_browser())
    }

    pub fn open(id: &str, name: &str, url: &str) -> Result<(), String> {
        let (_, bundle_id, _) = MAC_APPS
            .iter()
            .find(|(i, _, app)| *i == id && is_installed(i, app))
            .ok_or_else(|| not_installed(name))?;
        let mut command = Command::new("/usr/bin/open");
        command.args(["-b", bundle_id, url]);
        // `open` returns once the browser has the address.
        output_within(command, Duration::from_secs(10))
            .map(|_| ())
            .ok_or_else(|| not_started(name))
    }
}

#[cfg(windows)]
mod os {
    use super::*;
    use std::os::windows::process::CommandExt;
    use windows_sys::Win32::Globalization::{GetOEMCP, MultiByteToWideChar};

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    /// `reg.exe` writes in the OEM code page.
    fn decode(bytes: &[u8]) -> Option<String> {
        let len = i32::try_from(bytes.len()).ok()?;
        // A code page never yields more UTF-16 units than it has bytes.
        let mut wide = vec![0u16; bytes.len()];
        // SAFETY: both pointers are valid for the lengths given with them.
        let written = unsafe {
            MultiByteToWideChar(GetOEMCP(), 0, bytes.as_ptr(), len, wide.as_mut_ptr(), len)
        };
        wide.truncate(usize::try_from(written).ok()?);
        Some(String::from_utf16_lossy(&wide))
    }

    fn query(key: &str, value: &[&str]) -> Option<String> {
        let root = std::env::var_os("SystemRoot")?;
        let mut command = Command::new(PathBuf::from(root).join("System32").join("reg.exe"));
        command
            .args(["query", key])
            .args(value)
            .creation_flags(CREATE_NO_WINDOW);
        let out = output_within(command, LOOKUP_TIMEOUT)?;
        let (found, expand) = reg_value(&decode(&out)?)?;
        Some(if expand {
            expand_vars(&found, |name| std::env::var(name).ok())
        } else {
            found
        })
    }

    fn exe_path(exe: &str) -> Option<PathBuf> {
        ["HKCU", "HKLM"].into_iter().find_map(|hive| {
            let key = format!(r"{hive}\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\{exe}");
            let path = PathBuf::from(query(&key, &["/ve"])?.trim_matches('"'));
            path.is_file().then_some(path)
        })
    }

    pub fn scan() -> (Vec<&'static str>, Option<&'static str>) {
        let found = WINDOWS_EXES
            .iter()
            .filter(|(_, exe)| exe_path(exe).is_some())
            .map(|(id, _)| *id)
            .collect();
        let default = query(
            r"HKCU\SOFTWARE\Microsoft\Windows\Shell\Associations\UrlAssociations\http\UserChoice",
            &["/v", "ProgId"],
        );
        (found, default.as_deref().and_then(browser_of_prog_id))
    }

    pub fn open(id: &str, name: &str, url: &str) -> Result<(), String> {
        let path = WINDOWS_EXES
            .iter()
            .find(|(i, _)| *i == id)
            .and_then(|(_, exe)| exe_path(exe))
            .ok_or_else(|| not_installed(name))?;
        let mut command = Command::new(path);
        command.arg(url);
        launch(command).map_err(|_| not_started(name))
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
mod os {
    pub fn scan() -> (Vec<&'static str>, Option<&'static str>) {
        (Vec::new(), None)
    }

    pub fn open(_id: &str, name: &str, _url: &str) -> Result<(), String> {
        Err(super::not_installed(name))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const URL: &str = "http://game.localhost:8080/?t=a%20b&x=$(y)";

    fn argv(exec: &str) -> Vec<String> {
        exec_argv(exec, URL).unwrap()
    }

    #[test]
    fn refuses_other_addresses_without_repeating_them() {
        assert!(check_url(URL).is_ok());
        assert!(check_url("https://example.com/").is_ok());
        for bad in [
            "file:///etc/passwd",
            "-http://x",
            "http://a b",
            "http://a\n",
            "http://a\u{0}",
            "",
        ] {
            let error = open_in("firefox", bad).unwrap_err();
            assert_eq!(error, "That address can't be opened in a browser.");
        }
        assert_eq!(
            open_in("lynx", URL).unwrap_err(),
            "That browser isn't supported."
        );
    }

    #[test]
    fn lists_in_table_order_with_a_found_default() {
        let got = assemble(&["safari", "chrome", "chrome"], Some("firefox"));
        let ids: Vec<&str> = got.browsers.iter().map(|b| b.id.as_str()).collect();
        assert_eq!(ids, ["chrome", "safari"]);
        assert_eq!(got.default_id, None);
        let got = assemble(&["chrome"], Some("chrome"));
        assert_eq!(got.default_id.as_deref(), Some("chrome"));
    }

    #[test]
    fn places_the_url_as_one_argument() {
        assert_eq!(argv("firefox %u"), ["firefox", URL]);
        assert_eq!(argv("chrome %U"), ["chrome", URL]);
        assert_eq!(argv("opera"), ["opera", URL]);
        assert_eq!(argv("x %F %i %c %k"), ["x", URL]);
        assert_eq!(
            argv("x --url=%u 100%%"),
            ["x", &format!("--url={URL}"), "100%"]
        );
        assert_eq!(
            argv("flatpak run --file-forwarding com.google.Chrome @@u %U @@"),
            [
                "flatpak",
                "run",
                "--file-forwarding",
                "com.google.Chrome",
                "@@u",
                URL,
                "@@"
            ]
        );
    }

    #[test]
    fn follows_the_quoting_rules() {
        assert_eq!(
            split_exec(r#""/opt/My Browser/run" "a\"b\$c\\d\e" "" x"y z""#).unwrap(),
            ["/opt/My Browser/run", r#"a"b$c\d\e"#, "", "xy z"]
        );
        assert_eq!(split_exec(r#"x "open"#), None);
        assert_eq!(exec_argv("", URL), None);
        assert_eq!(exec_argv("%u", ""), None);
        assert_eq!(unescape(r#"a\sb\\\\c\"#), r"a b\\c\");
    }

    #[test]
    fn reads_only_the_desktop_entry_group() {
        let text =
            "# c\n[Desktop Action new]\nExec=no\n[Desktop Entry]\nName=F\nExec = firefox %u\n\
                    [Desktop Action private]\nExec=firefox --private-window %u\nHidden=true\n";
        assert_eq!(desktop_exec(text).as_deref(), Some("firefox %u"));
        assert_eq!(desktop_exec("[Desktop Entry]\nExec=x\nHidden=true\n"), None);
        assert_eq!(desktop_exec("[Desktop Action a]\nExec=x\n"), None);
    }

    #[test]
    fn scans_directories_by_precedence() {
        let temp = tempfile::tempdir().unwrap();
        let (user, system) = (temp.path().join("user"), temp.path().join("system"));
        let write = |dir: &Path, name: &str, body: &str| {
            let apps = dir.join("applications");
            std::fs::create_dir_all(&apps).unwrap();
            std::fs::write(apps.join(name), format!("[Desktop Entry]\n{body}\n")).unwrap();
        };
        write(&system, "firefox.desktop", "Exec=system-firefox %u");
        write(&user, "firefox.desktop", "Exec=user-firefox %u");
        write(&system, "google-chrome.desktop", "Exec=chrome %U");
        write(&user, "google-chrome.desktop", "Hidden=true");
        write(&system, "com.google.Chrome.desktop", "Exec=flatpak-chrome");
        write(
            &system,
            "org.mozilla.firefox.desktop",
            "Exec=flatpak-firefox",
        );
        write(&system, "other.desktop", "Exec=other");
        let dirs = [user, system, temp.path().join("missing")];
        let first = |found: &[(&str, String)], id: &str| {
            found.iter().find(|f| f.0 == id).map(|f| f.1.clone())
        };

        let found = scan_desktop(&dirs, None);
        assert_eq!(first(&found, "firefox").unwrap(), "user-firefox %u");
        assert_eq!(first(&found, "chrome").unwrap(), "flatpak-chrome");
        assert_eq!(first(&found, "brave"), None);

        let found = scan_desktop(&dirs, Some("org.mozilla.firefox.desktop"));
        assert_eq!(first(&found, "firefox").unwrap(), "flatpak-firefox");
    }

    #[test]
    fn builds_the_data_directories() {
        let home = Path::new("/h");
        let dirs = data_dirs(Some(home), None, Some(""));
        let expected = [
            "/h/.local/share",
            "/usr/local/share",
            "/usr/share",
            "/h/.local/share/flatpak/exports/share",
            "/var/lib/flatpak/exports/share",
            "/var/lib/snapd/desktop",
        ];
        assert_eq!(dirs, expected.map(PathBuf::from));
        let dirs = data_dirs(Some(home), Some("/d"), Some("/a:rel:/b"));
        assert_eq!(dirs[..3], ["/d", "/a", "/b"].map(PathBuf::from));
    }

    #[test]
    fn strips_what_an_appimage_added() {
        let vars = |list: &[(&str, &str)]| -> Vec<(String, String)> {
            list.iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect()
        };
        assert!(appimage_env(&vars(&[("LD_LIBRARY_PATH", "/mine")])).is_empty());
        let got = appimage_env(&vars(&[
            ("APPDIR", "/tmp/app"),
            ("LD_LIBRARY_PATH", "/tmp/app/usr/lib:/mine:"),
            ("GTK_PATH", "/tmp/app/usr/lib/gtk"),
            ("OTHER", "/tmp/apple"),
        ]));
        let expected = [
            ("APPDIR", None),
            ("LD_LIBRARY_PATH", Some("/mine")),
            ("GTK_PATH", None),
        ];
        assert_eq!(
            got,
            expected.map(|(k, v)| (k.to_string(), v.map(str::to_string)))
        );
        let got = appimage_env(&vars(&[("APPIMAGE", "/a"), ("LD_PRELOAD", "x.so")]));
        assert!(got.contains(&("LD_PRELOAD".to_string(), None)));
    }

    #[test]
    fn maps_desktop_bundle_and_prog_ids() {
        assert_eq!(
            browser_of_desktop_id("chromium_chromium.desktop"),
            Some("chromium")
        );
        assert_eq!(browser_of_desktop_id("epiphany.desktop"), None);
        assert_eq!(browser_of_bundle_id("COM.GOOGLE.CHROME"), Some("chrome"));
        assert_eq!(browser_of_bundle_id("com.example"), None);
        for (prog_id, id) in [
            ("ChromeHTML", "chrome"),
            ("MSEdgeHTM", "edge"),
            ("FirefoxURL-308046B0AF4A39CB", "firefox"),
            ("BraveHTML", "brave"),
            ("VivaldiHTM.ABC", "vivaldi"),
            ("OperaStable", "opera"),
        ] {
            assert_eq!(browser_of_prog_id(prog_id), Some(id));
        }
        assert_eq!(browser_of_prog_id("IE.HTTP"), None);
        let ids = DESKTOP_IDS.iter().map(|d| d.1);
        let ids = ids.chain(MAC_APPS.iter().map(|m| m.0));
        for id in ids.chain(WINDOWS_EXES.iter().map(|w| w.0)) {
            assert!(name_of(id).is_some(), "{id}");
        }
    }

    #[test]
    fn reads_the_default_from_launch_services() {
        let json =
            br#"[{"LSHandlerContentType":"public.html","LSHandlerRoleAll":"com.brave.browser"},
            {"LSHandlerURLScheme":"http","LSHandlerRoleAll":"org.mozilla.firefox"}]"#;
        assert_eq!(default_from_handlers(json), Some("firefox"));
        assert_eq!(default_from_handlers(b"[]"), Some("safari"));
        let unknown = br#"[{"LSHandlerURLScheme":"http","LSHandlerRoleAll":"a.b"}]"#;
        assert_eq!(default_from_handlers(unknown), None);
        assert_eq!(default_from_handlers(b"not json"), None);
    }

    #[test]
    fn reads_reg_output() {
        let out = "\r\nHKEY_CURRENT_USER\\Software\\x\r\n    (Standard)    REG_SZ    C:\\Program Files\\a.exe\r\n\r\n";
        assert_eq!(
            reg_value(out),
            Some((r"C:\Program Files\a.exe".into(), false))
        );
        assert_eq!(
            reg_value("    ProgId    REG_EXPAND_SZ    %A%\\b"),
            Some((r"%A%\b".into(), true))
        );
        assert_eq!(reg_value("    (Default)    REG_SZ    "), None);
        assert_eq!(reg_value("ERROR: not found"), None);
        let lookup = |name: &str| (name == "A").then(|| "C:".to_string());
        assert_eq!(expand_vars(r"%A%\b", lookup), r"C:\b");
        assert_eq!(expand_vars("%B%A% 5%", lookup), "%BC: 5%");
    }

    #[cfg(unix)]
    #[test]
    fn gives_up_on_a_slow_lookup() {
        let sh = |script: &str| {
            let mut command = Command::new("sh");
            command.args(["-c", script]);
            command
        };
        let quick = Duration::from_millis(500);
        assert_eq!(output_within(sh("echo ok"), quick).unwrap(), b"ok\n");
        assert_eq!(output_within(sh("exit 1"), quick), None);
        assert_eq!(output_within(sh("exec sleep 5"), quick), None);
        assert_eq!(output_within(sh("sleep 2 & echo ok"), quick), None);
    }
}
