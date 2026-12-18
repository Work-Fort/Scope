//! Linux desktop: `<video>` frames come out solid green (#scope#1025).
//!
//! WebKitGTK plays media through GStreamer and, by default, hands decoded
//! frames to its compositor through its DMA-BUF video sink (zero-copy import
//! of the decoder's buffers). With VA-API/NVDEC hardware decoders on some
//! drivers, that import misreads the buffer layout (plane offsets, pitch or
//! modifier, seen with 1080x1920 portrait H.264): every pixel is read as
//! Y=U=V=0, a solid green picture. The same file decodes fine with ffmpeg
//! and in the Android app.
//!
//! WebKitGTK's own `WEBKIT_GST_DMABUF_SINK_DISABLED=1` (read once in the web
//! process, `1` or `true` turns it on) drops just that sink: frames go
//! through the GStreamer GL sink (upload into GL textures) instead. Decoding
//! stays as it was (hardware where available, `avdec_h264` from the
//! `gst-libav` dependency otherwise), and the page itself keeps the DMA-BUF
//! renderer: `WEBKIT_DISABLE_DMABUF_RENDERER` is left alone, so UI
//! compositing stays GPU-accelerated.
//!
//! The variable is set before the webview (and so the web process, which
//! inherits our environment) starts. A value the user already set wins, and
//! `WORKFORT_LINUX_HW_VIDEO=1` leaves the stock WebKitGTK video path on.

use std::ffi::OsString;

/// WebKitGTK: turns its DMA-BUF video sink off (`1`/`true`).
pub const DMABUF_SINK_DISABLED: &str = "WEBKIT_GST_DMABUF_SINK_DISABLED";
/// WorkFort: `1`/`true`/`yes`/`on` keeps the stock WebKitGTK video sink.
pub const HW_VIDEO_OPT_OUT: &str = "WORKFORT_LINUX_HW_VIDEO";

/// The variables to set, given a lookup into the current environment.
/// Nothing for a variable the user set (to any value, even empty) or when
/// the user opted out.
pub fn plan(get: impl Fn(&str) -> Option<OsString>) -> Vec<(&'static str, &'static str)> {
    if get(HW_VIDEO_OPT_OUT).is_some_and(|v| is_truthy(&v)) {
        return Vec::new();
    }
    [(DMABUF_SINK_DISABLED, "1")]
        .into_iter()
        .filter(|(name, _)| get(name).is_none())
        .collect()
}

fn is_truthy(value: &OsString) -> bool {
    matches!(
        value.to_string_lossy().trim().to_ascii_lowercase().as_str(),
        "1" | "true" | "yes" | "on"
    )
}

/// Applies `plan` to the process environment. Must run on the main thread
/// at the start of `run()`, before other threads or any webview exist.
pub fn configure() {
    let vars = plan(|name| std::env::var_os(name));
    if vars.is_empty() {
        log::debug!("WebKitGTK video sink left as configured");
    }
    for (name, value) in vars {
        std::env::set_var(name, value);
        log::debug!("set {name}={value} for WebKitGTK video playback");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn plan_with(env: &[(&str, &str)]) -> Vec<(&'static str, &'static str)> {
        let env: HashMap<String, OsString> = env
            .iter()
            .map(|(k, v)| (k.to_string(), OsString::from(v)))
            .collect();
        plan(|name| env.get(name).cloned())
    }

    #[test]
    fn disables_dmabuf_video_sink_by_default() {
        assert_eq!(plan_with(&[]), vec![(DMABUF_SINK_DISABLED, "1")]);
    }

    #[test]
    fn never_touches_the_dmabuf_renderer() {
        assert!(plan_with(&[])
            .iter()
            .all(|(name, _)| *name != "WEBKIT_DISABLE_DMABUF_RENDERER"));
    }

    #[test]
    fn keeps_a_value_the_user_set() {
        assert!(plan_with(&[(DMABUF_SINK_DISABLED, "0")]).is_empty());
        assert!(plan_with(&[(DMABUF_SINK_DISABLED, "")]).is_empty());
        assert!(plan_with(&[(DMABUF_SINK_DISABLED, "1")]).is_empty());
    }

    #[test]
    fn opt_out_keeps_the_stock_video_path() {
        for v in ["1", "true", "TRUE", "yes", "on", " 1 "] {
            assert!(plan_with(&[(HW_VIDEO_OPT_OUT, v)]).is_empty(), "{v:?}");
        }
    }

    #[test]
    fn falsy_opt_out_still_applies_the_fix() {
        for v in ["0", "false", "no", "off", ""] {
            assert_eq!(
                plan_with(&[(HW_VIDEO_OPT_OUT, v)]),
                vec![(DMABUF_SINK_DISABLED, "1")],
                "{v:?}"
            );
        }
    }

    /// The name is WebKitGTK's own: it must be in the linked library, so a
    /// rename upstream fails here rather than silently doing nothing.
    #[test]
    fn variable_name_is_read_by_the_linked_webkitgtk() {
        let Ok(out) = std::process::Command::new("pkg-config")
            .args(["--variable=libdir", "webkit2gtk-4.1"])
            .output()
        else {
            eprintln!("pkg-config not available; skipped");
            return;
        };
        let libdir = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let lib = std::path::Path::new(&libdir).join("libwebkit2gtk-4.1.so.0");
        let Ok(bytes) = std::fs::read(&lib) else {
            eprintln!("{} not readable; skipped", lib.display());
            return;
        };
        let needle = format!("{DMABUF_SINK_DISABLED}\0");
        assert!(
            bytes.windows(needle.len()).any(|w| w == needle.as_bytes()),
            "{DMABUF_SINK_DISABLED} not found in {}",
            lib.display()
        );
    }
}
