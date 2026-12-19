//! Linux desktop: `<video>` frames come out solid green (#scope#1025,
//! #sharkfin#2112).
//!
//! WebKitGTK plays media through GStreamer. Stock, a hardware decoder
//! (VA-API, NVDEC, V4L2, Vulkan, ...) hands its frames over as GPU memory
//! (`memory:DMABuf`, `memory:VAMemory`, `memory:GLMemory`) and WebKit
//! imports them zero-copy into its compositor, first through its DMA-BUF
//! video sink, else through its GStreamer GL sink (`glupload` imports the
//! same DMA-BUFs into EGL). On some drivers that import misreads the buffer
//! layout (plane offsets, pitch or modifier; H.264 1920x1080 and 1080x1920
//! are coded 1088 high/wide and cropped), or a player runs out of decoder
//! surfaces with several inline `<video>`s on a page: the picture is read
//! as Y=U=V=0, solid green, while audio and timing are fine. The same file
//! decodes fine with ffmpeg and in the Android app.
//!
//! `WEBKIT_GST_DMABUF_SINK_DISABLED=1` alone (v0.37.3) left the GL sink's
//! DMA-BUF import in place, and frames stayed green. So, by default, there
//! is no GPU memory anywhere on the video path:
//!
//! - `GST_PLUGIN_FEATURE_RANK` ranks the hardware video decoders `0` (NONE),
//!   so decodebin never picks them: `avdec_*` from `gst-libav` (an AUR
//!   `depends`) decodes into system memory.
//! - `WEBKIT_GST_DISABLE_GL_SINK=1` drops the GL sink, and with it the
//!   DMA-BUF sink: WebKit takes system-memory frames and uploads them as
//!   plain textures. This also covers a hardware decoder this list misses
//!   (a renamed or per-GPU feature such as `varenderD129h264dec`): with no
//!   GL or DMA-BUF caps downstream it must download into system memory.
//! - `WEBKIT_GST_DMABUF_SINK_DISABLED=1` stays, for WebKit versions whose
//!   DMA-BUF sink does not hang off the GL sink.
//!
//! The page itself keeps the DMA-BUF renderer: `WEBKIT_DISABLE_DMABUF_RENDERER`
//! is left alone, so UI compositing stays GPU-accelerated.
//!
//! The variables are set before the webview (and so the web process, which
//! inherits our environment) starts. A variable the user already set (to any
//! value) is left as is, and `WORKFORT_LINUX_HW_VIDEO=1` leaves the stock
//! WebKitGTK video path (hardware decoding, zero-copy sinks) on.

use std::ffi::OsString;

/// WebKitGTK: turns its DMA-BUF video sink off (`1`/`true`).
pub const DMABUF_SINK_DISABLED: &str = "WEBKIT_GST_DMABUF_SINK_DISABLED";
/// WebKitGTK: turns its GStreamer GL video sink off (`1`).
pub const GL_SINK_DISABLED: &str = "WEBKIT_GST_DISABLE_GL_SINK";
/// GStreamer: `feature:rank,...`, applied when GStreamer initialises.
pub const FEATURE_RANK: &str = "GST_PLUGIN_FEATURE_RANK";
/// WorkFort: `1`/`true`/`yes`/`on` keeps the stock WebKitGTK video path.
pub const HW_VIDEO_OPT_OUT: &str = "WORKFORT_LINUX_HW_VIDEO";

/// GStreamer hardware video decoders (H.264, H.265, VP8, VP9, AV1, MPEG-2)
/// ranked NONE by default. Names GStreamer does not know are ignored.
pub const HW_DECODERS: &[&str] = &[
    // VA-API (gst-plugins-bad `va`).
    "vah264dec",
    "vah265dec",
    "vavp8dec",
    "vavp9dec",
    "vaav1dec",
    "vampeg2dec",
    // Legacy VA-API (gstreamer-vaapi).
    "vaapidecodebin",
    "vaapih264dec",
    "vaapih265dec",
    "vaapivp8dec",
    "vaapivp9dec",
    "vaapiav1dec",
    "vaapimpeg2dec",
    // NVIDIA NVDEC (gst-plugins-bad `nvcodec`).
    "nvh264dec",
    "nvh265dec",
    "nvvp8dec",
    "nvvp9dec",
    "nvav1dec",
    "nvmpeg2videodec",
    "nvh264sldec",
    "nvh265sldec",
    "nvvp8sldec",
    "nvvp9sldec",
    "nvav1sldec",
    "nvautogpuh264dec",
    "nvautogpuh265dec",
    "nvautogpuvp8dec",
    "nvautogpuvp9dec",
    "nvautogpuav1dec",
    "nvcudah264dec",
    "nvcudah265dec",
    // V4L2 stateful and stateless (gst-plugins-good / -bad).
    "v4l2h264dec",
    "v4l2h265dec",
    "v4l2vp8dec",
    "v4l2vp9dec",
    "v4l2av1dec",
    "v4l2mpeg2dec",
    "v4l2slh264dec",
    "v4l2slh265dec",
    "v4l2slvp8dec",
    "v4l2slvp9dec",
    "v4l2slav1dec",
    "v4l2slmpeg2dec",
    // Vulkan Video.
    "vulkanh264dec",
    "vulkanh265dec",
    "vulkanvp9dec",
    "vulkanav1dec",
    // Intel Media SDK / oneVPL.
    "msdkh264dec",
    "msdkh265dec",
    "msdkvp8dec",
    "msdkvp9dec",
    "msdkav1dec",
    "msdkmpeg2dec",
    "qsvh264dec",
    "qsvh265dec",
    "qsvvp9dec",
    "qsvav1dec",
];

/// `GST_PLUGIN_FEATURE_RANK` value ranking every [`HW_DECODERS`] entry 0.
pub fn feature_rank_value() -> String {
    HW_DECODERS
        .iter()
        .map(|name| format!("{name}:0"))
        .collect::<Vec<_>>()
        .join(",")
}

/// The variables to set, given a lookup into the current environment.
/// Nothing for a variable the user set (to any value, even empty) or when
/// the user opted out.
pub fn plan(get: impl Fn(&str) -> Option<OsString>) -> Vec<(&'static str, String)> {
    if get(HW_VIDEO_OPT_OUT).is_some_and(|v| is_truthy(&v)) {
        return Vec::new();
    }
    [
        (DMABUF_SINK_DISABLED, "1".to_string()),
        (GL_SINK_DISABLED, "1".to_string()),
        (FEATURE_RANK, feature_rank_value()),
    ]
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
        log::debug!("WebKitGTK video path left as configured");
    }
    for (name, value) in vars {
        std::env::set_var(name, &value);
        log::debug!("set {name} for WebKitGTK video playback (software decode, no GL sink)");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    /// WebKitGTK variables this module sets: each must be read by the linked
    /// `libwebkit2gtk-4.1`.
    const WEBKIT_VARS: [&str; 2] = [DMABUF_SINK_DISABLED, GL_SINK_DISABLED];

    fn plan_with(env: &[(&str, &str)]) -> Vec<(&'static str, String)> {
        let env: HashMap<String, OsString> = env
            .iter()
            .map(|(k, v)| (k.to_string(), OsString::from(v)))
            .collect();
        plan(|name| env.get(name).cloned())
    }

    fn names(plan: &[(&'static str, String)]) -> Vec<&'static str> {
        plan.iter().map(|(name, _)| *name).collect()
    }

    fn defaults() -> Vec<(&'static str, String)> {
        vec![
            (DMABUF_SINK_DISABLED, "1".to_string()),
            (GL_SINK_DISABLED, "1".to_string()),
            (FEATURE_RANK, feature_rank_value()),
        ]
    }

    #[test]
    fn sets_every_guardrail_by_default() {
        assert_eq!(plan_with(&[]), defaults());
    }

    #[test]
    fn feature_rank_demotes_every_hardware_family() {
        let value = feature_rank_value();
        let entries: Vec<&str> = value.split(',').collect();
        assert_eq!(entries.len(), HW_DECODERS.len());
        assert!(entries
            .iter()
            .all(|e| e.ends_with(":0") && !e.contains(' ')));
        for codec in ["h264", "h265", "vp8", "vp9", "av1"] {
            for family in ["va", "vaapi", "nv", "nvautogpu", "v4l2", "v4l2sl"] {
                let name = format!("{family}{codec}dec:0");
                assert!(entries.contains(&name.as_str()), "{name} missing");
            }
        }
        for name in [
            "vaapidecodebin",
            "nvcudah264dec",
            "vulkanh264dec",
            "vulkanh265dec",
            "vulkanav1dec",
            "vulkanvp9dec",
        ] {
            assert!(entries.contains(&format!("{name}:0").as_str()), "{name}");
        }
        // Software decoders must stay pluggable.
        assert!(!value.contains("avdec"));
        let mut unique = HW_DECODERS.to_vec();
        unique.sort();
        unique.dedup();
        assert_eq!(unique.len(), HW_DECODERS.len(), "duplicate names");
    }

    #[test]
    fn never_touches_the_dmabuf_renderer() {
        assert!(!names(&plan_with(&[])).contains(&"WEBKIT_DISABLE_DMABUF_RENDERER"));
    }

    #[test]
    fn keeps_each_value_the_user_set() {
        for name in [DMABUF_SINK_DISABLED, GL_SINK_DISABLED, FEATURE_RANK] {
            for v in ["0", "", "1", "vah264dec:256"] {
                let plan = plan_with(&[(name, v)]);
                assert!(!names(&plan).contains(&name), "{name}={v:?}");
                assert_eq!(plan.len(), 2, "{name}={v:?}: others still set");
            }
        }
        assert!(plan_with(&[
            (DMABUF_SINK_DISABLED, "0"),
            (GL_SINK_DISABLED, "0"),
            (FEATURE_RANK, ""),
        ])
        .is_empty());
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
            assert_eq!(plan_with(&[(HW_VIDEO_OPT_OUT, v)]), defaults(), "{v:?}");
        }
    }

    fn webkit_lib() -> Option<PathBuf> {
        let out = Command::new("pkg-config")
            .args(["--variable=libdir", "webkit2gtk-4.1"])
            .output()
            .ok()?;
        let libdir = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let lib = Path::new(&libdir).join("libwebkit2gtk-4.1.so.0");
        lib.exists().then_some(lib)
    }

    /// The names are WebKitGTK's own: they must be in the linked library, so
    /// a rename upstream fails here rather than silently doing nothing.
    #[test]
    fn variable_names_are_read_by_the_linked_webkitgtk() {
        let Some(lib) = webkit_lib() else {
            eprintln!("libwebkit2gtk-4.1 not found; skipped");
            return;
        };
        let bytes = std::fs::read(&lib).expect("read libwebkit2gtk");
        for var in WEBKIT_VARS {
            let needle = format!("{var}\0");
            assert!(
                bytes.windows(needle.len()).any(|w| w == needle.as_bytes()),
                "{var} not found in {}",
                lib.display()
            );
        }
    }

    fn gst_tool(name: &str) -> Option<PathBuf> {
        let path = std::env::var_os("PATH")?;
        std::env::split_paths(&path)
            .map(|dir| dir.join(name))
            .find(|p| p.is_file())
    }

    fn has_element(inspect: &Path, element: &str) -> bool {
        Command::new(inspect)
            .arg("--exists")
            .arg(element)
            .status()
            .is_ok_and(|s| s.success())
    }

    fn with_plan(cmd: &mut Command) -> &mut Command {
        for (name, _) in defaults() {
            cmd.env_remove(name);
        }
        cmd.env_remove(HW_VIDEO_OPT_OUT);
        for (name, value) in plan_with(&[]) {
            cmd.env(name, value);
        }
        cmd
    }

    /// GStreamer parses the whole `GST_PLUGIN_FEATURE_RANK` value: a feature
    /// named after the list is still ranked, and so is every listed decoder
    /// this machine has.
    #[test]
    fn gstreamer_applies_the_feature_ranks() {
        let Some(inspect) = gst_tool("gst-inspect-1.0") else {
            eprintln!("gst-inspect-1.0 not found; skipped");
            return;
        };
        let rank_of = |element: &str, extra: &str| -> String {
            let mut cmd = Command::new(&inspect);
            with_plan(&mut cmd);
            if !extra.is_empty() {
                cmd.env(FEATURE_RANK, format!("{},{extra}", feature_rank_value()));
            }
            let out = cmd.arg(element).output().expect("gst-inspect-1.0");
            String::from_utf8_lossy(&out.stdout)
                .lines()
                .find(|l| l.trim_start().starts_with("Rank"))
                .unwrap_or_default()
                .to_string()
        };
        let sentinel = ["theoradec", "vorbisdec", "opusdec", "videoconvert"]
            .into_iter()
            .find(|e| has_element(&inspect, e));
        if let Some(sentinel) = sentinel {
            let rank = rank_of(sentinel, &format!("{sentinel}:0"));
            assert!(rank.contains("none (0)"), "{sentinel}: {rank}");
        }
        for decoder in HW_DECODERS.iter().filter(|d| has_element(&inspect, d)) {
            let rank = rank_of(decoder, "");
            assert!(rank.contains("none (0)"), "{decoder}: {rank}");
        }
    }

    /// A frame is solid green when every pixel is Y=U=V=0 converted to RGB:
    /// no red or blue, some green.
    fn solid_green(rgb: &[u8]) -> bool {
        rgb.chunks_exact(3)
            .all(|p| p[0] < 16 && p[2] < 16 && p[1] > 48)
    }

    #[test]
    fn solid_green_detects_zeroed_yuv_only() {
        assert!(solid_green(&[0, 135, 0, 2, 128, 1, 0, 77, 0]));
        assert!(!solid_green(&[0, 135, 0, 200, 200, 200]));
        assert!(!solid_green(&[0, 0, 0, 0, 0, 0]));
    }

    const W: usize = 64;
    const H: usize = 36;

    /// Decodes `source` (a gst-launch fragment ending in encoded video) with
    /// the planned environment, as `count` concurrent pipelines, into small
    /// RGB frames; returns each pipeline's frames and verbose log.
    fn decode_concurrently(
        launch: &Path,
        source: &str,
        frames: usize,
        count: usize,
    ) -> Vec<(Vec<Vec<u8>>, String)> {
        let dir = tempfile::tempdir().unwrap();
        let children: Vec<_> = (0..count)
            .map(|i| {
                let out = dir.path().join(format!("frames-{i}.rgb"));
                let pipeline = format!(
                    "{source} ! decodebin ! videoconvert ! videoscale ! \
                     video/x-raw,format=RGB,width={W},height={H} ! \
                     identity eos-after={frames} ! filesink location={}",
                    out.display()
                );
                let mut cmd = Command::new(launch);
                with_plan(&mut cmd)
                    .arg("-v")
                    .args(pipeline.split_whitespace())
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped());
                (out, cmd.spawn().expect("gst-launch-1.0"))
            })
            .collect();
        children
            .into_iter()
            .map(|(out, child)| {
                let result = child.wait_with_output().expect("gst-launch-1.0");
                let log = String::from_utf8_lossy(&result.stdout).to_string()
                    + &String::from_utf8_lossy(&result.stderr);
                assert!(result.status.success(), "pipeline failed:\n{log}");
                let bytes = std::fs::read(&out).unwrap_or_default();
                let frames = bytes.chunks_exact(W * H * 3).map(<[u8]>::to_vec).collect();
                (frames, log)
            })
            .collect()
    }

    fn assert_no_green(results: &[(Vec<Vec<u8>>, String)], what: &str, expected: Option<&str>) {
        for (i, (frames, log)) in results.iter().enumerate() {
            assert!(!frames.is_empty(), "{what} #{i}: no frames\n{log}");
            for (n, frame) in frames.iter().enumerate() {
                assert!(!solid_green(frame), "{what} #{i}: frame {n} solid green");
                let (lo, hi) = frame
                    .iter()
                    .fold((255u8, 0u8), |(lo, hi), &b| (lo.min(b), hi.max(b)));
                assert!(hi - lo > 32, "{what} #{i}: frame {n} flat ({lo}..{hi})");
            }
            for decoder in HW_DECODERS {
                assert!(
                    !plugged(log, decoder),
                    "{what} #{i}: hardware decoder {decoder} plugged"
                );
            }
            if let Some(dec) = expected {
                assert!(plugged(log, dec), "{what} #{i}: {dec} not plugged\n{log}");
            }
        }
    }

    /// Whether `gst-launch-1.0 -v` output names an instance of `factory`
    /// (`.../GstDecodeBin:decodebin0/GstVaH264Dec:vah264dec0.GstPad:src`,
    /// `avdec_h264:avdec_h264-0`).
    fn plugged(log: &str, factory: &str) -> bool {
        let needle = format!(":{factory}");
        log.match_indices(&needle).any(|(at, _)| {
            log[at + needle.len()..]
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_digit() || c == '-')
        })
    }

    /// Encodes a synthetic test pattern (H.264 when an encoder is present,
    /// else Theora) and decodes it in three concurrent pipelines with the
    /// planned environment: every frame has a picture, none is solid green,
    /// and no hardware decoder is plugged.
    #[test]
    fn synthetic_stream_decodes_without_green_frames() {
        let (Some(launch), Some(inspect)) =
            (gst_tool("gst-launch-1.0"), gst_tool("gst-inspect-1.0"))
        else {
            eprintln!("GStreamer tools not found; skipped");
            return;
        };
        let needed = [
            "videotestsrc",
            "decodebin",
            "videoconvert",
            "videoscale",
            "identity",
        ];
        if !needed.iter().all(|e| has_element(&inspect, e)) {
            eprintln!("GStreamer base elements missing; skipped");
            return;
        }
        let encoders = [
            ("x264enc", "x264enc ! h264parse", "avdec_h264"),
            ("openh264enc", "openh264enc ! h264parse", "avdec_h264"),
            ("theoraenc", "theoraenc", "theoradec"),
        ];
        let Some((enc, chain, dec)) = encoders.into_iter().find(|(enc, chain, dec)| {
            has_element(&inspect, enc)
                && has_element(&inspect, dec)
                && (!chain.contains("h264parse") || has_element(&inspect, "h264parse"))
        }) else {
            eprintln!("no encoder/decoder pair; skipped");
            return;
        };
        eprintln!("synthetic stream: {enc} -> {dec}");
        let source = format!(
            "videotestsrc num-buffers=12 pattern=smpte ! \
             video/x-raw,format=I420,width=1080,height=1920,framerate=30/1 ! {chain}"
        );
        let results = decode_concurrently(&launch, &source, 10, 3);
        assert_no_green(&results, enc, Some(dec));
    }

    /// The real clip from #sharkfin#2112 (never committed): point
    /// `WORKFORT_GREEN_TEST_CLIP` at an H.264 MP4 to decode it in three
    /// concurrent pipelines with the planned environment.
    #[test]
    fn real_clip_decodes_without_green_frames() {
        let Some(clip) = std::env::var_os("WORKFORT_GREEN_TEST_CLIP") else {
            eprintln!("WORKFORT_GREEN_TEST_CLIP not set; skipped");
            return;
        };
        let (Some(launch), Some(inspect)) =
            (gst_tool("gst-launch-1.0"), gst_tool("gst-inspect-1.0"))
        else {
            eprintln!("GStreamer tools not found; skipped");
            return;
        };
        let needed = [
            "qtdemux",
            "h264parse",
            "avdec_h264",
            "decodebin",
            "identity",
        ];
        if let Some(missing) = needed.iter().find(|e| !has_element(&inspect, e)) {
            eprintln!("{missing} missing; skipped");
            return;
        }
        let source = format!(
            "filesrc location={} ! qtdemux ! h264parse",
            Path::new(&clip).display()
        );
        let results = decode_concurrently(&launch, &source, 60, 3);
        assert_no_green(&results, "clip", Some("avdec_h264"));
    }
}
