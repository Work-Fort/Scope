//! Detect the operating system's preferred clock format (12h vs 24h).
//!
//! Linux: GNOME `clock-format` (only on GNOME), else the `LC_TIME` `t_fmt`.
//!
//! The shell exposes the result to service remotes as
//! `window.__WORKFORT_HOUR_CYCLE__` / `<html data-hour-cycle>`, so they can
//! format times the way the user's desktop does instead of falling back to the
//! WebView's locale default (WebKitGTK is usually 12h).

/// Returns `"h23"` or `"h12"` when the OS preference can be determined, or
/// `None` when it cannot (the shell then leaves remotes on their own default).
#[tauri::command]
pub async fn get_system_hour_cycle() -> Option<String> {
    tauri::async_runtime::spawn_blocking(detect)
        .await
        .ok()
        .flatten()
        .map(str::to_string)
}

#[cfg(all(
    unix,
    not(any(target_os = "android", target_os = "ios", target_os = "macos"))
))]
fn detect() -> Option<&'static str> {
    gnome_clock_format().or_else(locale_time_format)
}

/// macOS/Windows/mobile: not detected yet (Android is handled by the native
/// bridge in `MainActivity.kt`).
#[cfg(not(all(
    unix,
    not(any(target_os = "android", target_os = "ios", target_os = "macos"))
)))]
fn detect() -> Option<&'static str> {
    None
}

/// GNOME desktop setting: `org.gnome.desktop.interface clock-format`.
///
/// Only trusted on GNOME: elsewhere the schema is usually installed but unused,
/// and `gsettings` returns its default (`'24h'`), which would mask the locale.
#[cfg(all(
    unix,
    not(any(target_os = "android", target_os = "ios", target_os = "macos"))
))]
fn gnome_clock_format() -> Option<&'static str> {
    if !is_gnome_desktop(std::env::var("XDG_CURRENT_DESKTOP").ok().as_deref()) {
        return None;
    }
    let out = std::process::Command::new("gsettings")
        .args(["get", "org.gnome.desktop.interface", "clock-format"])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    parse_gsettings_clock_format(&String::from_utf8_lossy(&out.stdout))
}

/// Locale fallback: the `t_fmt` of the effective `LC_TIME`
/// (`LC_ALL` > `LC_TIME` > `LANG`), read via `locale -k LC_TIME` so the
/// process-global C locale is never mutated.
#[cfg(all(
    unix,
    not(any(target_os = "android", target_os = "ios", target_os = "macos"))
))]
fn locale_time_format() -> Option<&'static str> {
    let out = std::process::Command::new("locale")
        .args(["-k", "LC_TIME"])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let t_fmt = text.lines().find_map(|line| {
        line.trim()
            .strip_prefix("t_fmt=")
            .map(|v| v.trim().trim_matches('"').to_string())
    })?;
    hour_cycle_from_strftime(&t_fmt)
}

/// `XDG_CURRENT_DESKTOP` is a colon-separated list (e.g. `ubuntu:GNOME`).
#[cfg_attr(
    not(all(
        unix,
        not(any(target_os = "android", target_os = "ios", target_os = "macos"))
    )),
    allow(dead_code)
)]
fn is_gnome_desktop(xdg_current_desktop: Option<&str>) -> bool {
    xdg_current_desktop
        .unwrap_or("")
        .split(':')
        .any(|d| d.eq_ignore_ascii_case("GNOME"))
}

/// Parses `gsettings` output such as `'24h'` or `'12h'`.
#[cfg_attr(
    not(all(
        unix,
        not(any(target_os = "android", target_os = "ios", target_os = "macos"))
    )),
    allow(dead_code)
)]
fn parse_gsettings_clock_format(raw: &str) -> Option<&'static str> {
    match raw.trim().trim_matches(|c| c == '\'' || c == '"') {
        "24h" => Some("h23"),
        "12h" => Some("h12"),
        _ => None,
    }
}

/// Maps a strftime time pattern to an hour cycle: `%H`/`%k`/`%R`/`%T` mean
/// 24-hour, `%I`/`%l`/`%r`/`%p` mean 12-hour.
#[cfg_attr(
    not(all(
        unix,
        not(any(target_os = "android", target_os = "ios", target_os = "macos"))
    )),
    allow(dead_code)
)]
fn hour_cycle_from_strftime(fmt: &str) -> Option<&'static str> {
    let mut chars = fmt.chars();
    let mut saw_24 = false;
    while let Some(c) = chars.next() {
        if c != '%' {
            continue;
        }
        // Skip glibc flags/modifiers such as `%-I`, `%_H`, `%EH`, `%OI`.
        let mut spec = chars.next();
        while matches!(spec, Some('-' | '_' | '0' | '^' | '#' | 'E' | 'O')) {
            spec = chars.next();
        }
        match spec {
            Some('I' | 'l' | 'r' | 'p' | 'P') => return Some("h12"),
            Some('H' | 'k' | 'R' | 'T') => saw_24 = true,
            _ => {}
        }
    }
    saw_24.then_some("h23")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gsettings_values() {
        assert_eq!(parse_gsettings_clock_format("'24h'\n"), Some("h23"));
        assert_eq!(parse_gsettings_clock_format("'12h'"), Some("h12"));
        assert_eq!(parse_gsettings_clock_format("'auto'"), None);
        assert_eq!(parse_gsettings_clock_format(""), None);
    }

    #[test]
    fn gnome_detection() {
        assert!(is_gnome_desktop(Some("GNOME")));
        assert!(is_gnome_desktop(Some("ubuntu:GNOME")));
        assert!(is_gnome_desktop(Some("GNOME-Classic:GNOME")));
        assert!(!is_gnome_desktop(Some("KDE")));
        assert!(!is_gnome_desktop(Some("Hyprland")));
        assert!(!is_gnome_desktop(Some("")));
        assert!(!is_gnome_desktop(None));
    }

    #[test]
    fn strftime_patterns() {
        assert_eq!(hour_cycle_from_strftime("%H:%M:%S"), Some("h23"));
        assert_eq!(hour_cycle_from_strftime("%T"), Some("h23"));
        assert_eq!(hour_cycle_from_strftime("%R"), Some("h23"));
        assert_eq!(hour_cycle_from_strftime("%I:%M:%S %p"), Some("h12"));
        assert_eq!(hour_cycle_from_strftime("%r"), Some("h12"));
        assert_eq!(hour_cycle_from_strftime("%-I:%M %p"), Some("h12"));
        assert_eq!(hour_cycle_from_strftime("%OH:%OM"), Some("h23"));
        assert_eq!(hour_cycle_from_strftime("%%H"), None);
        assert_eq!(hour_cycle_from_strftime(""), None);
        assert_eq!(hour_cycle_from_strftime("%M:%S"), None);
    }
}
