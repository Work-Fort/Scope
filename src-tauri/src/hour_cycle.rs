//! Detect the operating system's preferred clock format (12h vs 24h).
//!
//! Linux: GNOME `clock-format` (only on GNOME), else the `LC_TIME` `t_fmt`.
//! macOS: the `AppleICUForce24HourTime` / `AppleICUForce12HourTime` overrides
//! (System Settings > General > Date & Time > 24-hour time), else the current
//! locale's short time pattern (CoreFoundation, which applies user overrides).
//! Windows: the user locale's `LOCALE_STIMEFORMAT` (Region > Long time).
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

#[cfg(target_os = "macos")]
fn detect() -> Option<&'static str> {
    macos_forced_hour_cycle().or_else(|| hour_cycle_from_ldml(&macos_locale_time_pattern()?))
}

#[cfg(windows)]
fn detect() -> Option<&'static str> {
    hour_cycle_from_ldml(&windows_time_format()?)
}

/// Mobile: not detected here (Android is handled by the native bridge in
/// `MainActivity.kt`).
#[cfg(any(target_os = "android", target_os = "ios"))]
fn detect() -> Option<&'static str> {
    None
}

/// The explicit macOS 24-hour / 12-hour switch, when the user set one.
#[cfg(target_os = "macos")]
fn macos_forced_hour_cycle() -> Option<&'static str> {
    let read = |key: &str| {
        let out = std::process::Command::new("defaults")
            .args(["read", "-g", key])
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .output()
            .ok()?;
        out.status
            .success()
            .then(|| parse_defaults_bool(&String::from_utf8_lossy(&out.stdout)))
            .flatten()
    };
    if read("AppleICUForce24HourTime") == Some(true) {
        return Some("h23");
    }
    if read("AppleICUForce12HourTime") == Some(true) {
        return Some("h12");
    }
    None
}

/// The current locale's short time pattern (ICU/LDML, e.g. `h:mm a`).
#[cfg(target_os = "macos")]
fn macos_locale_time_pattern() -> Option<String> {
    use core_foundation::base::TCFType;
    use core_foundation::string::CFString;
    use core_foundation_sys::base::{kCFAllocatorDefault, CFRelease};
    use core_foundation_sys::date_formatter::{
        kCFDateFormatterNoStyle, kCFDateFormatterShortStyle, CFDateFormatterCreate,
        CFDateFormatterGetFormat,
    };
    use core_foundation_sys::locale::CFLocaleCopyCurrent;

    // SAFETY: Create/Copy results are released once; the format string follows
    // the Get rule (owned by the formatter) and is copied before the release.
    unsafe {
        let locale = CFLocaleCopyCurrent();
        if locale.is_null() {
            return None;
        }
        let formatter = CFDateFormatterCreate(
            kCFAllocatorDefault,
            locale,
            kCFDateFormatterNoStyle,
            kCFDateFormatterShortStyle,
        );
        CFRelease(locale.cast());
        if formatter.is_null() {
            return None;
        }
        let format = CFDateFormatterGetFormat(formatter);
        let pattern =
            (!format.is_null()).then(|| CFString::wrap_under_get_rule(format).to_string());
        CFRelease(formatter.cast());
        pattern
    }
}

/// The user locale's time format (e.g. `h:mm:ss tt` or `HH:mm:ss`).
#[cfg(windows)]
fn windows_time_format() -> Option<String> {
    use windows_sys::Win32::Globalization::{GetLocaleInfoEx, LOCALE_STIMEFORMAT};

    let mut buf = [0u16; 128];
    // SAFETY: a null locale name means LOCALE_NAME_USER_DEFAULT; the call
    // writes at most `buf.len()` UTF-16 units and returns 0 on failure.
    let written = unsafe {
        GetLocaleInfoEx(
            std::ptr::null(),
            LOCALE_STIMEFORMAT,
            buf.as_mut_ptr(),
            buf.len() as i32,
        )
    };
    let written = usize::try_from(written).ok().filter(|&n| n > 0)?;
    let units = &buf[..written.min(buf.len())];
    let len = units.iter().position(|&c| c == 0).unwrap_or(units.len());
    String::from_utf16(&units[..len]).ok()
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

/// Maps an LDML/ICU (macOS) or Windows time pattern to an hour cycle: `H`/`k`
/// mean 24-hour, `h`/`K` mean 12-hour. Text in single quotes is literal (`''`
/// is a quote).
#[cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]
fn hour_cycle_from_ldml(pattern: &str) -> Option<&'static str> {
    let mut quoted = false;
    let mut saw_24 = false;
    for c in pattern.chars() {
        match c {
            '\'' => quoted = !quoted,
            _ if quoted => {}
            'h' | 'K' => return Some("h12"),
            'H' | 'k' => saw_24 = true,
            _ => {}
        }
    }
    saw_24.then_some("h23")
}

/// Parses `defaults read` output for a boolean key (`1`/`0`, `true`/`false`).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn parse_defaults_bool(raw: &str) -> Option<bool> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" => Some(true),
        "0" | "false" | "no" => Some(false),
        _ => None,
    }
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

    #[test]
    fn ldml_patterns() {
        // macOS (ICU) short time patterns.
        assert_eq!(hour_cycle_from_ldml("h:mm a"), Some("h12"));
        assert_eq!(hour_cycle_from_ldml("HH:mm"), Some("h23"));
        assert_eq!(hour_cycle_from_ldml("H:mm"), Some("h23"));
        assert_eq!(hour_cycle_from_ldml("a h:mm"), Some("h12"));
        assert_eq!(hour_cycle_from_ldml("K:mm a"), Some("h12"));
        assert_eq!(hour_cycle_from_ldml("kk:mm"), Some("h23"));
        assert_eq!(hour_cycle_from_ldml("H 'h' mm"), Some("h23"));
        assert_eq!(hour_cycle_from_ldml("HH'h'mm"), Some("h23"));
        assert_eq!(hour_cycle_from_ldml("h 'o''clock' a"), Some("h12"));
        // Windows LOCALE_STIMEFORMAT.
        assert_eq!(hour_cycle_from_ldml("h:mm:ss tt"), Some("h12"));
        assert_eq!(hour_cycle_from_ldml("HH:mm:ss"), Some("h23"));
        assert_eq!(hour_cycle_from_ldml("tt hh:mm:ss"), Some("h12"));
        assert_eq!(hour_cycle_from_ldml("H.mm.ss"), Some("h23"));
        // No hour field.
        assert_eq!(hour_cycle_from_ldml("mm:ss"), None);
        assert_eq!(hour_cycle_from_ldml("'HH'"), None);
        assert_eq!(hour_cycle_from_ldml(""), None);
    }

    #[test]
    fn defaults_booleans() {
        assert_eq!(parse_defaults_bool("1\n"), Some(true));
        assert_eq!(parse_defaults_bool("0"), Some(false));
        assert_eq!(parse_defaults_bool("TRUE"), Some(true));
        assert_eq!(parse_defaults_bool(""), None);
    }
}
