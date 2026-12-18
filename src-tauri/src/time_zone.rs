//! Host display time zone for service remotes.
//!
//! WebKitGTK/ICU ships its own time-zone rules, which can lag behind the
//! system tzdata (e.g. America/Edmonton moving to UTC-6 year-round while ICU
//! still applies MST, UTC-7). This reads the system's side: its current offset
//! and every offset change from 2020 to two years ahead. The shell
//! (`web/shell/src/lib/time-zone.ts`) compares them with the WebView and, when
//! they disagree, publishes them to remotes (contracts: #scope#4546 and
//! #sharkfin#894).
//!
//! Unix (Linux, macOS): libc `localtime_r` over the system tzdata. Windows: the
//! active dynamic time zone (`GetDynamicTimeZoneInformation` +
//! `SystemTimeToTzSpecificLocalTimeEx`), i.e. the rules Windows Update ships.

use serde::Serialize;

#[cfg(windows)]
mod windows;
mod windows_zones;

/// 2020-01-01T00:00:00Z, the start of the published range.
const RANGE_START_SECS: i64 = 1_577_836_800;
const DAY_SECS: i64 = 24 * 60 * 60;
/// Two years, counting a leap day.
const RANGE_AHEAD_SECS: i64 = 731 * DAY_SECS;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostTimeZone {
    /// The system's current UTC offset in minutes east of UTC.
    pub system_offset_minutes: i32,
    /// System zone name (IANA, e.g. `America/Edmonton`) when known.
    pub system_zone: Option<String>,
    /// The system's current offset as a zone `Intl` accepts.
    pub fixed_zone: String,
    /// The system's offsets, oldest first; never empty.
    pub offsets: Vec<OffsetChange>,
    /// End of the range that `offsets` covers.
    pub until_utc_ms: i64,
}

/// An offset that applies from `from_utc_ms` until the next entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OffsetChange {
    pub from_utc_ms: i64,
    /// Minutes east of UTC (UTC-6 is `-360`).
    pub offset_minutes: i32,
}

/// Reads the system's UTC offsets. Returns `None` when they cannot be read.
#[tauri::command]
pub fn get_host_time_zone() -> Option<HostTimeZone> {
    reload_system_zone();
    let now = i64::try_from(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?
            .as_secs(),
    )
    .ok()?;
    let until = now + RANGE_AHEAD_SECS;
    let offset_at = system_offsets()?;
    let system_offset_minutes = offset_at(now)?;
    Some(HostTimeZone {
        system_offset_minutes,
        system_zone: system_zone_name(),
        fixed_zone: fixed_offset_zone(system_offset_minutes),
        offsets: offset_changes(RANGE_START_SECS, until, offset_at)?,
        until_utc_ms: until * 1000,
    })
}

/// Lists the offset at `start` and each change up to `end` (Unix seconds).
///
/// Looks at one time per day, then bisects to the exact second of a change. An
/// offset that lasted less than a day could be missed.
fn offset_changes(
    start: i64,
    end: i64,
    offset_at: impl Fn(i64) -> Option<i32>,
) -> Option<Vec<OffsetChange>> {
    let entry = |secs: i64, offset_minutes| OffsetChange {
        from_utc_ms: secs * 1000,
        offset_minutes,
    };
    let mut offset = offset_at(start)?;
    let mut changes = vec![entry(start, offset)];
    let mut day = start;
    while day < end {
        let next_day = (day + DAY_SECS).min(end);
        let next_offset = offset_at(next_day)?;
        if next_offset != offset {
            // `before` still has the old offset, `after` no longer does.
            let (mut before, mut after) = (day, next_day);
            while after - before > 1 {
                let middle = before + (after - before) / 2;
                if offset_at(middle)? == offset {
                    before = middle;
                } else {
                    after = middle;
                }
            }
            changes.push(entry(after, next_offset));
            offset = next_offset;
        }
        day = next_day;
    }
    Some(changes)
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

/// Picks up `/etc/localtime` / `$TZ` changes made while the app runs:
/// `localtime_r` is not required to re-read the zone (glibc caches it).
fn reload_system_zone() {
    // SAFETY: `tzset` takes no arguments.
    #[cfg(unix)]
    unsafe {
        tzset()
    };
}

/// The system's UTC offset (minutes east) at a Unix time, from libc
/// `localtime_r` (`tm_gmtoff`), i.e. the system tzdata.
#[cfg(unix)]
fn system_offset_minutes_at(secs: i64) -> Option<i32> {
    let time = secs as libc::time_t;
    // SAFETY: `localtime_r` writes into the zeroed `tm` we own and returns null
    // on failure.
    unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        if libc::localtime_r(&time, &mut tm).is_null() {
            return None;
        }
        i32::try_from(tm.tm_gmtoff / 60).ok()
    }
}

/// Reads the system's UTC offset (minutes east) at a Unix time.
#[cfg(unix)]
fn system_offsets() -> Option<impl Fn(i64) -> Option<i32>> {
    Some(system_offset_minutes_at)
}

/// Reads the system's UTC offset (minutes east) at a Unix time, under the zone
/// active now (read once, so a whole range uses the same rules).
#[cfg(windows)]
fn system_offsets() -> Option<impl Fn(i64) -> Option<i32>> {
    let zone = windows::DynamicZone::current()?;
    Some(move |secs| zone.offset_minutes_at(secs))
}

#[cfg(not(any(unix, windows)))]
fn system_offsets() -> Option<fn(i64) -> Option<i32>> {
    None
}

/// The system zone name: `$TZ` (a zone name, not a POSIX rule), else the
/// `/etc/localtime` symlink target below `zoneinfo/` (Linux, and macOS's
/// `/var/db/timezone/zoneinfo/...`), else on Windows the active zone's key
/// name mapped to IANA.
fn system_zone_name() -> Option<String> {
    if let Ok(tz) = std::env::var("TZ") {
        let tz = tz.trim_start_matches(':');
        if !tz.is_empty() && !tz.starts_with('/') && tz.contains('/') {
            return Some(tz.to_string());
        }
    }
    #[cfg(windows)]
    {
        windows::DynamicZone::current()
            .and_then(|zone| windows_zones::windows_to_iana(&zone.key_name()))
            .map(str::to_string)
    }
    #[cfg(not(windows))]
    {
        let target = std::fs::read_link("/etc/localtime").ok()?;
        zone_from_localtime_path(&target.to_string_lossy())
    }
}

#[cfg_attr(windows, allow(dead_code))]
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

    // 2026-03-08T09:00:00Z and 2026-11-01T08:00:00Z, in seconds.
    const SPRING: i64 = 1_772_960_400;
    const AUTUMN: i64 = 1_793_520_000;

    fn pairs(changes: Option<Vec<OffsetChange>>) -> Vec<(i64, i32)> {
        changes
            .expect("offsets")
            .iter()
            .map(|c| (c.from_utc_ms, c.offset_minutes))
            .collect()
    }

    /// An Edmonton-style rule change: the clocks go forward and stay there.
    #[test]
    fn finds_the_exact_second_of_a_rule_change() {
        let offset_at = |t| Some(if t < SPRING { -420 } else { -360 });
        let start = SPRING - 100 * DAY_SECS - 12_345;
        assert_eq!(
            pairs(offset_changes(start, SPRING + 900 * DAY_SECS, offset_at)),
            [(start * 1000, -420), (SPRING * 1000, -360)]
        );
    }

    #[test]
    fn finds_half_hour_changes_in_order() {
        let offset_at = |t| {
            Some(if (SPRING..AUTUMN).contains(&t) {
                630
            } else {
                660
            })
        };
        assert_eq!(
            pairs(offset_changes(
                RANGE_START_SECS,
                AUTUMN + DAY_SECS,
                offset_at
            )),
            [
                (RANGE_START_SECS * 1000, 660),
                (SPRING * 1000, 630),
                (AUTUMN * 1000, 660)
            ]
        );
    }

    #[test]
    fn a_zone_without_changes_has_one_entry() {
        assert_eq!(
            pairs(offset_changes(RANGE_START_SECS, AUTUMN, |_| Some(330))),
            [(RANGE_START_SECS * 1000, 330)]
        );
    }

    #[test]
    fn a_change_at_the_end_is_included_and_a_later_one_is_not() {
        let offset_at = |t| Some(if t < SPRING { 0 } else { 60 });
        let start = SPRING - 10 * DAY_SECS - 7;
        assert_eq!(pairs(offset_changes(start, SPRING, offset_at)).len(), 2);
        assert_eq!(pairs(offset_changes(start, SPRING - 1, offset_at)).len(), 1);
    }

    #[test]
    fn an_unreadable_offset_gives_no_list() {
        assert_eq!(
            offset_changes(RANGE_START_SECS, AUTUMN, |t| (t < SPRING).then_some(0)),
            None
        );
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

    #[test]
    fn macos_localtime_symlink_zone() {
        assert_eq!(
            zone_from_localtime_path("/var/db/timezone/zoneinfo/America/Edmonton"),
            Some("America/Edmonton".to_string())
        );
    }

    #[test]
    fn windows_key_names_map_to_iana() {
        use windows_zones::windows_to_iana;
        assert_eq!(
            windows_to_iana("Mountain Standard Time"),
            Some("America/Denver")
        );
        assert_eq!(
            windows_to_iana("mountain standard time"),
            Some("America/Denver")
        );
        assert_eq!(
            windows_to_iana("Pacific Standard Time"),
            Some("America/Los_Angeles")
        );
        assert_eq!(
            windows_to_iana("W. Europe Standard Time"),
            Some("Europe/Berlin")
        );
        assert_eq!(
            windows_to_iana("India Standard Time"),
            Some("Asia/Calcutta")
        );
        assert_eq!(windows_to_iana("UTC"), Some("Etc/UTC"));
        assert_eq!(windows_to_iana("Nowhere Standard Time"), None);
    }

    /// Whatever zone this machine uses, the list must match the system on each
    /// side of every change.
    #[cfg(any(unix, windows))]
    #[test]
    fn reads_system_offsets() {
        let offset_at = system_offsets().expect("system offsets");
        let host = get_host_time_zone().expect("system offsets");
        assert!((-12 * 60..=14 * 60).contains(&host.system_offset_minutes));
        assert_eq!(
            host.fixed_zone,
            fixed_offset_zone(host.system_offset_minutes)
        );
        assert_eq!(host.offsets[0].from_utc_ms, RANGE_START_SECS * 1000);
        for pair in host.offsets.windows(2) {
            let at = pair[1].from_utc_ms / 1000;
            assert!(pair[0].from_utc_ms < pair[1].from_utc_ms);
            assert_eq!(offset_at(at - 1), Some(pair[0].offset_minutes));
            assert_eq!(offset_at(at), Some(pair[1].offset_minutes));
        }
    }

    #[test]
    fn serializes_the_names_the_shell_reads() {
        let host = HostTimeZone {
            system_offset_minutes: -360,
            system_zone: None,
            fixed_zone: "Etc/GMT+6".into(),
            offsets: vec![OffsetChange {
                from_utc_ms: 1,
                offset_minutes: -360,
            }],
            until_utc_ms: 2,
        };
        assert_eq!(
            serde_json::to_value(host).unwrap(),
            serde_json::json!({
                "systemOffsetMinutes": -360,
                "systemZone": null,
                "fixedZone": "Etc/GMT+6",
                "offsets": [{ "fromUtcMs": 1, "offsetMinutes": -360 }],
                "untilUtcMs": 2,
            })
        );
    }
}
