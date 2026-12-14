//! Host display time zone for service remotes.
//!
//! WebKitGTK/ICU ships its own time-zone rules, which can lag behind the
//! system tzdata (e.g. America/Edmonton moving to UTC-6 year-round while ICU
//! still applies MST, UTC-7). When the WebView's current UTC offset disagrees
//! with the system's, the shell publishes a fixed-offset zone as
//! `window.__WORKFORT_TIME_ZONE__` / `<html data-time-zone>` so remotes can
//! pass it to `Intl` as `timeZone` (contract: #scope#4546).

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostTimeZone {
    /// The system's current UTC offset in minutes east of UTC.
    pub system_offset_minutes: i32,
    /// System zone name (IANA, e.g. `America/Edmonton`) when known.
    pub system_zone: Option<String>,
    /// Zone remotes should use, or `None` when the WebView already agrees.
    pub display_zone: Option<String>,
}

/// Compares the system's current UTC offset with the WebView's and returns
/// the display zone the shell should publish.
///
/// `webview_offset_minutes` is JavaScript's `new Date().getTimezoneOffset()`
/// (minutes *west* of UTC, so UTC-6 is `360`). Returns `None` when the system
/// offset cannot be read.
#[tauri::command]
pub fn get_host_time_zone(webview_offset_minutes: i32) -> Option<HostTimeZone> {
    let system_offset_minutes = system_offset_minutes()?;
    Some(HostTimeZone {
        system_offset_minutes,
        system_zone: system_zone_name(),
        display_zone: display_zone(system_offset_minutes, -webview_offset_minutes),
    })
}

/// Returns the zone to publish when the offsets (both minutes east of UTC)
/// disagree, else `None`.
fn display_zone(system_east: i32, webview_east: i32) -> Option<String> {
    (system_east != webview_east).then(|| fixed_offset_zone(system_east))
}

/// Formats a fixed UTC offset as a zone `Intl` accepts: whole hours as IANA
/// `Etc/GMT±N` (POSIX-inverted sign: UTC-6 is `Etc/GMT+6`), otherwise an
/// offset string such as `+05:30`.
fn fixed_offset_zone(east_minutes: i32) -> String {
    if east_minutes == 0 {
        return "Etc/GMT".to_string();
    }
    let hours = east_minutes / 60;
    // The Etc/GMT zones only cover UTC-12..UTC+14.
    if east_minutes % 60 == 0 && (-12..=14).contains(&hours) {
        return if hours > 0 {
            format!("Etc/GMT-{hours}")
        } else {
            format!("Etc/GMT+{}", -hours)
        };
    }
    let sign = if east_minutes < 0 { '-' } else { '+' };
    let abs = east_minutes.unsigned_abs();
    format!("{sign}{:02}:{:02}", abs / 60, abs % 60)
}

#[cfg(unix)]
unsafe extern "C" {
    /// POSIX `tzset(3)` (not bound by the `libc` crate on every target).
    fn tzset();
}

/// The system's current UTC offset (minutes east), from libc `localtime_r`
/// (`tm_gmtoff`), i.e. the system tzdata.
#[cfg(unix)]
fn system_offset_minutes() -> Option<i32> {
    // SAFETY: `tzset` takes no arguments; `time` with a null pointer only
    // returns the time; `localtime_r` writes into the zeroed `tm` we own and
    // returns null on failure.
    unsafe {
        // `localtime_r` is not required to re-read the zone (glibc caches
        // it); `tzset` picks up `/etc/localtime` / `$TZ` changes made while
        // the app runs.
        tzset();
        let now = libc::time(std::ptr::null_mut());
        let mut tm: libc::tm = std::mem::zeroed();
        if libc::localtime_r(&now, &mut tm).is_null() {
            return None;
        }
        i32::try_from(tm.tm_gmtoff / 60).ok()
    }
}

#[cfg(not(unix))]
fn system_offset_minutes() -> Option<i32> {
    None
}

/// The system zone name: `$TZ` (a zone name, not a POSIX rule), else the
/// `/etc/localtime` symlink target below `zoneinfo/`.
fn system_zone_name() -> Option<String> {
    if let Ok(tz) = std::env::var("TZ") {
        let tz = tz.trim_start_matches(':');
        if !tz.is_empty() && !tz.starts_with('/') && tz.contains('/') {
            return Some(tz.to_string());
        }
    }
    let target = std::fs::read_link("/etc/localtime").ok()?;
    zone_from_localtime_path(&target.to_string_lossy())
}

fn zone_from_localtime_path(path: &str) -> Option<String> {
    let (_, zone) = path.split_once("zoneinfo/")?;
    let zone = zone
        .trim_start_matches("posix/")
        .trim_start_matches("right/");
    (!zone.is_empty()).then(|| zone.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agreeing_offsets_publish_nothing() {
        assert_eq!(display_zone(-360, -360), None);
        assert_eq!(display_zone(0, 0), None);
    }

    /// Mocked mismatch: system tzdata says Edmonton is UTC-6 year-round,
    /// the WebView's ICU still applies MST (UTC-7, getTimezoneOffset 420).
    #[test]
    fn edmonton_icu_mismatch_publishes_fixed_zone() {
        assert_eq!(display_zone(-360, -420), Some("Etc/GMT+6".to_string()));
    }

    #[test]
    fn fixed_offset_formats() {
        assert_eq!(fixed_offset_zone(-360), "Etc/GMT+6");
        assert_eq!(fixed_offset_zone(60), "Etc/GMT-1");
        assert_eq!(fixed_offset_zone(0), "Etc/GMT");
        assert_eq!(fixed_offset_zone(840), "Etc/GMT-14");
        assert_eq!(fixed_offset_zone(-720), "Etc/GMT+12");
        assert_eq!(fixed_offset_zone(330), "+05:30");
        assert_eq!(fixed_offset_zone(345), "+05:45");
        assert_eq!(fixed_offset_zone(-210), "-03:30");
        assert_eq!(fixed_offset_zone(-780), "-13:00");
    }

    #[test]
    fn localtime_symlink_zone() {
        assert_eq!(
            zone_from_localtime_path("/usr/share/zoneinfo/America/Edmonton"),
            Some("America/Edmonton".to_string())
        );
        assert_eq!(
            zone_from_localtime_path("../usr/share/zoneinfo/posix/Europe/Berlin"),
            Some("Europe/Berlin".to_string())
        );
        assert_eq!(zone_from_localtime_path("/etc/foo"), None);
    }

    #[cfg(unix)]
    #[test]
    fn reads_system_offset() {
        let offset = system_offset_minutes().expect("localtime_r");
        assert!((-12 * 60..=14 * 60).contains(&offset));
    }
}
