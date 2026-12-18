//! Windows: the active dynamic time zone and its UTC offsets.
//!
//! `SystemTimeToTzSpecificLocalTimeEx` with the zone's
//! `DYNAMIC_TIME_ZONE_INFORMATION` applies the per-year rules Windows keeps in
//! the registry (updated by Windows Update), so rule changes such as Alberta's
//! move to UTC-6 year-round show up as soon as Windows ships them.

use windows_sys::Win32::Foundation::{FILETIME, SYSTEMTIME};
use windows_sys::Win32::System::Time::{
    FileTimeToSystemTime, GetDynamicTimeZoneInformation, SystemTimeToFileTime,
    SystemTimeToTzSpecificLocalTimeEx, DYNAMIC_TIME_ZONE_INFORMATION, TIME_ZONE_ID_INVALID,
};

/// Seconds from 1601-01-01 (FILETIME epoch) to 1970-01-01 (Unix epoch).
const FILETIME_UNIX_EPOCH_SECS: i64 = 11_644_473_600;
/// FILETIME counts 100 ns ticks.
const TICKS_PER_SEC: i64 = 10_000_000;
const TICKS_PER_MINUTE: i64 = 60 * TICKS_PER_SEC;

pub(super) struct DynamicZone(DYNAMIC_TIME_ZONE_INFORMATION);

impl DynamicZone {
    /// The zone Windows is set to now.
    pub(super) fn current() -> Option<Self> {
        // SAFETY: `info` is a plain C struct we own; the call fills it in and
        // reports failure as TIME_ZONE_ID_INVALID.
        unsafe {
            let mut info: DYNAMIC_TIME_ZONE_INFORMATION = std::mem::zeroed();
            if GetDynamicTimeZoneInformation(&mut info) == TIME_ZONE_ID_INVALID {
                return None;
            }
            Some(Self(info))
        }
    }

    /// The registry key name, e.g. `Mountain Standard Time`.
    pub(super) fn key_name(&self) -> String {
        let name = &self.0.TimeZoneKeyName;
        let len = name.iter().position(|&c| c == 0).unwrap_or(name.len());
        String::from_utf16_lossy(&name[..len])
    }

    /// The zone's UTC offset (minutes east) at a Unix time.
    pub(super) fn offset_minutes_at(&self, secs: i64) -> Option<i32> {
        let utc_ticks = secs
            .checked_add(FILETIME_UNIX_EPOCH_SECS)?
            .checked_mul(TICKS_PER_SEC)?;
        let utc_file = to_filetime(utc_ticks)?;
        // SAFETY: all pointers are to stack values we own; each call reports
        // failure by returning 0.
        let local_ticks = unsafe {
            let mut utc: SYSTEMTIME = std::mem::zeroed();
            if FileTimeToSystemTime(&utc_file, &mut utc) == 0 {
                return None;
            }
            let mut local: SYSTEMTIME = std::mem::zeroed();
            if SystemTimeToTzSpecificLocalTimeEx(&self.0, &utc, &mut local) == 0 {
                return None;
            }
            let mut local_file: FILETIME = std::mem::zeroed();
            if SystemTimeToFileTime(&local, &mut local_file) == 0 {
                return None;
            }
            from_filetime(local_file)
        };
        i32::try_from((local_ticks - utc_ticks) / TICKS_PER_MINUTE).ok()
    }
}

fn to_filetime(ticks: i64) -> Option<FILETIME> {
    let ticks = u64::try_from(ticks).ok()?;
    Some(FILETIME {
        dwLowDateTime: ticks as u32,
        dwHighDateTime: (ticks >> 32) as u32,
    })
}

fn from_filetime(file: FILETIME) -> i64 {
    ((u64::from(file.dwHighDateTime) << 32) | u64::from(file.dwLowDateTime)) as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filetime_round_trip() {
        let ticks = (1_772_960_400 + FILETIME_UNIX_EPOCH_SECS) * TICKS_PER_SEC;
        assert_eq!(from_filetime(to_filetime(ticks).unwrap()), ticks);
        assert!(to_filetime(-1).is_none());
    }

    #[test]
    fn current_zone_has_a_name_and_offset() {
        let zone = DynamicZone::current().expect("time zone");
        assert!(!zone.key_name().is_empty());
        let offset = zone.offset_minutes_at(1_772_960_400).expect("offset");
        assert!((-12 * 60..=14 * 60).contains(&offset));
    }
}
