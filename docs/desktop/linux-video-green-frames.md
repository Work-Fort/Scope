# Linux desktop: solid green `<video>` frames

Status: mitigated in the app (on by default), #scope#1025, #sharkfin#2112.

## Symptom

In WorkFort Desktop on Linux (Tauri + WebKitGTK), H.264 MP4 attachments play
as a solid green picture while audio and the timeline run. Seen with 1080x1920
portrait (#scope#1025) and, after the first fix, 1920x1080 landscape next to a
portrait clip that rendered (#sharkfin#2112). The same files play in the
Android app and decode cleanly with ffmpeg.

The #sharkfin#2112 clips (`d1213-progress-long-green-v3.mp4`, 16:9, green;
`d1213-progress-short-green-v4.mp4`, 9:16, fine) are encoded the same way:
H.264 High@4.0, 8-bit 4:2:0, limited range, BT.709 matrix, 4 reference frames,
30 fps, AAC 48 kHz, `moov` before `mdat`. Both are coded 1088 high (or wide)
and cropped to 1080. Only the orientation differs, so the file is not the
cause: which player turns green depends on the playback path, not the clip.

## Cause

Solid green is a frame read as Y=U=V=0. Stock WebKitGTK lets GStreamer pick a
hardware decoder (VA-API, NVDEC, V4L2, Vulkan, ...), which outputs GPU memory
(`memory:DMABuf`, `memory:VAMemory`, `memory:GLMemory`), and imports those
buffers zero-copy into its compositor: through its DMA-BUF video sink, or,
when that is off, through its GStreamer GL sink (`glupload` imports the same
DMA-BUFs into EGL). On some drivers the import misreads the buffer layout
(plane offsets, pitch or modifier; the 1088 coded / 1080 shown crop is a
classic trigger), or a player runs out of decoder surfaces with several inline
`<video>`s on one page.

The first fix (v0.37.3) set only `WEBKIT_GST_DMABUF_SINK_DISABLED=1`. That
moved frames onto the GL sink, which still imports hardware DMA-BUFs, so
v0.46.0 and v0.49.1 still showed green.

## Fix (app side)

`src-tauri/src/linux_video.rs`, run first in `run()` on Linux, sets these
before the webview (and its web process, which inherits the environment)
starts, so no GPU memory is left on the video path:

| Variable | Value | Layer |
| --- | --- | --- |
| `GST_PLUGIN_FEATURE_RANK` | every hardware video decoder `:0` | GStreamer: hardware decoders (VA-API, legacy VAAPI, NVDEC, V4L2 stateful and stateless, Vulkan, MSDK/QSV; H.264, H.265, VP8, VP9, AV1, MPEG-2) are never auto-plugged; `avdec_*` from `gst-libav` decodes into system memory. |
| `WEBKIT_GST_DISABLE_GL_SINK` | `1` | WebKitGTK: no GL sink (and no DMA-BUF sink); system-memory frames are uploaded as plain textures. Also covers a hardware decoder the rank list misses (per-GPU names such as `varenderD129h264dec`): with no GL/DMA-BUF caps downstream it has to download to system memory. |
| `WEBKIT_GST_DMABUF_SINK_DISABLED` | `1` | WebKitGTK: no DMA-BUF video sink (kept from v0.37.3). |

The rank list removes the hardware import at its source and the GL sink switch
removes the import step itself; each alone ends the DMA-BUF path for decoders
it covers, and together they leave none.

Both `WEBKIT_GST_*` names are checked against the linked
`libwebkit2gtk-4.1.so.0` in the unit tests (both present in WebKitGTK 2.54.3).
WebKitGTK already ignores the legacy `vaapi*` elements unless
`WEBKIT_GST_ENABLE_LEGACY_VAAPI` is set; they are in the rank list anyway.

`WEBKIT_DISABLE_DMABUF_RENDERER` is not touched: the page itself keeps the
DMA-BUF renderer and GPU compositing.

Cost: video is decoded and colour-converted on the CPU. A 1080p30 H.264 clip
is a fraction of one core with `avdec_h264`; several players on a page add up.

Other paths checked: the media proxy (`src-tauri/src/media_proxy.rs`) serves
each Range request independently (a concurrent multi-range test covers it), and
a truncated stream would stall rather than show green with a running timeline.
The AUR package depends on `gst-plugins-base`, `gst-plugins-good` (`qtdemux`)
and `gst-libav` (`avdec_h264`), which is all the software path needs.

## Switches

| Variable | Effect |
| --- | --- |
| `WORKFORT_LINUX_HW_VIDEO=1` | Sets none of the above: stock WebKitGTK video path (hardware decoding, zero-copy sinks). For A/B checks. |
| `GST_PLUGIN_FEATURE_RANK` | If set (any value), WorkFort leaves it as is, so the hardware decoders keep their stock ranks unless you list them. |
| `WEBKIT_GST_DISABLE_GL_SINK` | If set (any value), left as is; `0` brings the GL sink back. |
| `WEBKIT_GST_DMABUF_SINK_DISABLED` | If set (any value), left as is; `0` brings the DMA-BUF video sink back. |

## Checking a clip

The unit tests decode a synthetic stream in three concurrent pipelines with
the app's environment and fail on a solid green frame or a plugged hardware
decoder. To run the same check on a real clip (keep it out of the repo):

```sh
WORKFORT_GREEN_TEST_CLIP=/tmp/clip.mp4 cargo test --lib linux_video -- --nocapture
```
