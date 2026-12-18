# Linux desktop: solid green `<video>` frames

Status: mitigated in the app (on by default), #scope#1025.

## Symptom

In WorkFort Desktop on Linux (Tauri + WebKitGTK), an H.264 MP4 attachment
(seen with 1080x1920 portrait, High profile, `yuv420p`, `bt709`) played as a
solid green picture. The same file plays in the Android app and decodes
cleanly with ffmpeg.

## Cause

Solid green is a frame read as Y=U=V=0. WebKitGTK hands decoded frames to its
compositor through its GStreamer DMA-BUF video sink (zero-copy import of the
decoder's buffers). With VA-API/NVDEC hardware decoders on some drivers the
import misreads the buffer layout (plane offsets, pitch or modifier), so the
picture is empty while audio and timing are fine.

## Fix (app side)

`src-tauri/src/linux_video.rs`, run first in `run()` on Linux, sets WebKitGTK's
own `WEBKIT_GST_DMABUF_SINK_DISABLED=1` before the webview (and its web
process, which inherits the environment) starts. Frames then go through the
GStreamer GL sink instead. Decoding is unchanged: hardware where available,
otherwise `avdec_h264` from `gst-libav` (an AUR `depends`).

`WEBKIT_DISABLE_DMABUF_RENDERER` is not touched: the page itself keeps the
DMA-BUF renderer and GPU compositing.

## Switches

| Variable | Effect |
| --- | --- |
| `WEBKIT_GST_DMABUF_SINK_DISABLED` | WebKitGTK native. If set (any value), WorkFort leaves it as is; `0` brings the DMA-BUF video sink back. |
| `WORKFORT_LINUX_HW_VIDEO=1` | Keeps the stock WebKitGTK video path (DMA-BUF sink on). For A/B checks. |
| `WEBKIT_GST_DISABLE_GL_SINK=1` | WebKitGTK native, not set by default: also drops the GL sink (system-memory frames). Next step if frames stay green. |
| `GST_PLUGIN_FEATURE_RANK=vah264dec:0,vaapih264dec:0,nvh264dec:0` | GStreamer native, not set by default: forces software `avdec_h264`. Last resort to rule out the hardware decoder. |
