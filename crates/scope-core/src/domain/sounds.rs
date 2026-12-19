//! Per-application notification sounds (`workfort.common.v1.ServiceManifest.
//! notification_sounds`, `workfort.common.v1.Notification.sound`).
//!
//! Pylon already validates the map, but Scope re-checks every key and path
//! (defense in depth) before it reaches the shell: anything outside the v1
//! contract is dropped, so the host falls back to the system sound.
//!
//! - at most [`MAX_SOUNDS`] keys, each matching `^[a-z0-9_-]{1,32}$`; a map with
//!   more keys is dropped as a whole;
//! - values are service-relative `/ui/...` paths of at most [`MAX_PATH_BYTES`]
//!   bytes, with no scheme or host, no `//`, `.` / `..` segments, `\`, query,
//!   fragment, whitespace, control characters, percent-encoding or trailing `/`.
//!
//! The audio itself (16-bit PCM mono `.wav`, <= 256 KiB, <= 3 s) is validated
//! by the client that fetches it (`web/shell/src/lib/notification-sounds.ts`,
//! Android `NotificationSounds.kt`).

use std::collections::BTreeMap;

/// Most sound keys one service may declare.
pub const MAX_SOUNDS: usize = 8;
/// Longest sound key.
pub const MAX_KEY_LEN: usize = 32;
/// Longest sound asset path, in bytes.
pub const MAX_PATH_BYTES: usize = 256;

/// Whether `key` matches `^[a-z0-9_-]{1,32}$`.
pub fn is_valid_sound_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= MAX_KEY_LEN
        && key
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
}

/// Whether `path` is a safe service-relative `/ui/...` asset path.
pub fn is_valid_sound_path(path: &str) -> bool {
    if path.len() > MAX_PATH_BYTES || !path.starts_with("/ui/") || path.ends_with('/') {
        return false;
    }
    if path
        .chars()
        .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '\\' | '?' | '#' | '%'))
    {
        return false;
    }
    // Leading "" segment from the leading "/"; any other empty segment is "//".
    path.split('/')
        .skip(1)
        .all(|seg| !seg.is_empty() && seg != "." && seg != "..")
}

/// Keeps the valid entries of a declared sound map; drops the whole map when it
/// declares more than [`MAX_SOUNDS`] keys.
pub fn sanitize_notification_sounds<I>(sounds: I) -> BTreeMap<String, String>
where
    I: IntoIterator<Item = (String, String)>,
{
    let all: Vec<(String, String)> = sounds.into_iter().collect();
    if all.len() > MAX_SOUNDS {
        return BTreeMap::new();
    }
    all.into_iter()
        .filter(|(k, v)| is_valid_sound_key(k) && is_valid_sound_path(v))
        .collect()
}

/// A notification's `sound` key when it is well formed; otherwise `None`
/// (the host then uses the urgency fallback).
pub fn sanitize_sound_key(sound: Option<String>) -> Option<String> {
    sound
        .map(|s| s.trim().to_string())
        .filter(|s| is_valid_sound_key(s))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys() {
        for ok in [
            "default",
            "urgent",
            "a",
            "mention_2",
            "x-y",
            &"a".repeat(32),
        ] {
            assert!(is_valid_sound_key(ok), "{ok}");
        }
        for bad in ["", "Default", "a b", "ü", "a.b", "a/b", &"a".repeat(33)] {
            assert!(!is_valid_sound_key(bad), "{bad}");
        }
    }

    #[test]
    fn paths() {
        for ok in ["/ui/sounds/ping.wav", "/ui/a", "/ui/sounds/a-b_c.1.wav"] {
            assert!(is_valid_sound_path(ok), "{ok}");
        }
        let long = format!("/ui/{}", "a".repeat(253));
        assert_eq!(long.len(), 257);
        for bad in [
            "",
            "/ui/",
            "/ui",
            "ui/a.wav",
            "/api/a.wav",
            "https://x/ui/a.wav",
            "//evil/ui/a.wav",
            "/ui//a.wav",
            "/ui/./a.wav",
            "/ui/../a.wav",
            "/ui/a/..",
            "/ui/a\\b.wav",
            "/ui/a.wav?x=1",
            "/ui/a.wav#f",
            "/ui/a b.wav",
            "/ui/a\tb.wav",
            "/ui/a\u{7f}.wav",
            "/ui/%2e%2e/a.wav",
            "/ui/sounds/",
            long.as_str(),
        ] {
            assert!(!is_valid_sound_path(bad), "{bad:?}");
        }
        assert!(is_valid_sound_path(&long[..256]));
    }

    #[test]
    fn sanitize_drops_bad_entries_and_oversized_maps() {
        let m = sanitize_notification_sounds([
            ("default".to_string(), "/ui/d.wav".to_string()),
            ("Bad".to_string(), "/ui/b.wav".to_string()),
            ("urgent".to_string(), "/ui/../u.wav".to_string()),
        ]);
        assert_eq!(m.len(), 1);
        assert_eq!(m["default"], "/ui/d.wav");

        let nine = (0..9).map(|i| (format!("k{i}"), format!("/ui/{i}.wav")));
        assert!(sanitize_notification_sounds(nine).is_empty());
        let eight = (0..8).map(|i| (format!("k{i}"), format!("/ui/{i}.wav")));
        assert_eq!(sanitize_notification_sounds(eight).len(), 8);
    }

    #[test]
    fn sound_key() {
        assert_eq!(
            sanitize_sound_key(Some(" mention ".into())).as_deref(),
            Some("mention")
        );
        assert_eq!(sanitize_sound_key(Some("NOPE".into())), None);
        assert_eq!(sanitize_sound_key(Some(String::new())), None);
        assert_eq!(sanitize_sound_key(None), None);
    }
}
