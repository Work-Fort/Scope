// SPDX-License-Identifier: Apache-2.0

//go:build desktop

package webview

import "strings"

// Hardware video decoding shows solid green frames on some graphics drivers
// (docs/desktop/linux-video-green-frames.md). So GStreamer decodes in software, and no
// GPU memory is on the video's path. The page itself is still drawn by the GPU.
//
// hardwareVideo is the user's switch to keep WebKit's own way.
const hardwareVideo = "WORKFORT_LINUX_HW_VIDEO"

// hardwareDecoders are GStreamer's, by plugin. It ignores names that it doesn't know.
const hardwareDecoders = `
	vah264dec vah265dec vavp8dec vavp9dec vaav1dec vampeg2dec
	vaapidecodebin vaapih264dec vaapih265dec vaapivp8dec vaapivp9dec vaapiav1dec vaapimpeg2dec
	nvh264dec nvh265dec nvvp8dec nvvp9dec nvav1dec nvmpeg2videodec
	nvh264sldec nvh265sldec nvvp8sldec nvvp9sldec nvav1sldec
	nvautogpuh264dec nvautogpuh265dec nvautogpuvp8dec nvautogpuvp9dec nvautogpuav1dec nvcudah264dec nvcudah265dec
	v4l2h264dec v4l2h265dec v4l2vp8dec v4l2vp9dec v4l2av1dec v4l2mpeg2dec
	v4l2slh264dec v4l2slh265dec v4l2slvp8dec v4l2slvp9dec v4l2slav1dec v4l2slmpeg2dec
	vulkanh264dec vulkanh265dec vulkanvp9dec vulkanav1dec
	msdkh264dec msdkh265dec msdkvp8dec msdkvp9dec msdkav1dec msdkmpeg2dec
	qsvh264dec qsvh265dec qsvvp9dec qsvav1dec`

// videoEnv is what to set in an environment. A variable that the user set stays, also
// an empty one.
func videoEnv(lookup func(string) (string, bool)) map[string]string {
	v, _ := lookup(hardwareVideo)
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "1", "true", "yes", "on":
		return nil
	}
	set := map[string]string{
		"WEBKIT_GST_DMABUF_SINK_DISABLED": "1",
		"WEBKIT_GST_DISABLE_GL_SINK":      "1",
		"GST_PLUGIN_FEATURE_RANK":         strings.Join(strings.Fields(hardwareDecoders), ":0,") + ":0",
	}
	for name := range set {
		if _, ok := lookup(name); ok {
			delete(set, name)
		}
	}
	return set
}
