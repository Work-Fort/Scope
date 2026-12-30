// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"bytes"
	"cmp"
	"context"
	"encoding/base64"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"math"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/browserv1"
)

const (
	formatPNG  = browserv1.BrowserImageFormat_BROWSER_IMAGE_FORMAT_PNG
	formatJPEG = browserv1.BrowserImageFormat_BROWSER_IMAGE_FORMAT_JPEG

	jpegQuality = 85
	// maxPixels limits what a picture of the browser may need in memory.
	maxPixels = 100 << 20
)

// screenshot takes a picture only when nothing in the page is of a website that
// isn't approved: a frame can't be left out for sure, as the page could undo that.
func (t *tab) screenshot(ctx context.Context, a *browserv1.BrowserScreenshotAction) (*picture, error) {
	format, name := formatPNG, "png"
	if a.GetFormat() == formatJPEG {
		format, name = formatJPEG, "jpeg"
	}
	framesNow := func() (int, error) {
		err := t.cdp.caughtUp(ctx)
		t.mu.Lock()
		defer t.mu.Unlock()
		return t.frames, err
	}
	params := object{"format": name}
	if format == formatJPEG {
		params["quality"] = jpegQuality
	}
	for range tries {
		before, err := framesNow()
		if err != nil {
			return nil, err
		}
		if ok, err := t.onlyApproved(ctx); err != nil {
			return nil, err
		} else if !ok {
			return nil, refuse(CodeOriginApprovalRequired, "the page shows a frame of a website that the owner has not approved")
		}
		var shot struct{ Data string }
		if err := t.cdp.invoke(ctx, t.session, "Page.captureScreenshot", params, &shot); err != nil {
			return nil, err
		}
		// The same must hold after it, with no change to any frame in between.
		ok, err := t.onlyApproved(ctx)
		if err != nil {
			return nil, err
		}
		after, err := framesNow()
		if err != nil {
			return nil, err
		}
		if !ok || after != before {
			continue
		}
		data, err := base64.StdEncoding.DecodeString(shot.Data)
		if err != nil {
			return nil, err
		}
		return fit(ctx, &picture{format: format, data: data}, int(cmp.Or(a.GetMaxWidth(), MaxScreenshotSide)),
			int(cmp.Or(a.GetMaxHeight(), MaxScreenshotSide)), int(cmp.Or(a.GetMaxBytes(), MaxScreenshotBytes)))
	}
	return nil, refuse(CodeOriginApprovalRequired, "the frames of the page change all the time, so nobody can be sure what the picture shows")
}

// fit scales a picture down until it is within all bounds.
func fit(ctx context.Context, p *picture, maxWidth, maxHeight, maxBytes int) (*picture, error) {
	config, _, err := image.DecodeConfig(bytes.NewReader(p.data))
	if err != nil {
		return nil, err
	}
	if config.Width < 1 || config.Height < 1 || config.Width*config.Height > maxPixels {
		return nil, errors.New("the browser made a picture that is too large")
	}
	p.width, p.height = uint32(config.Width), uint32(config.Height)
	if config.Width <= maxWidth && config.Height <= maxHeight && len(p.data) <= maxBytes {
		return p, nil
	}
	whole, _, err := image.Decode(bytes.NewReader(p.data))
	if err != nil {
		return nil, err
	}
	scale := min(1, float64(maxWidth)/float64(config.Width), float64(maxHeight)/float64(config.Height))
	if scale == 1 {
		scale = math.Sqrt(float64(maxBytes)/float64(len(p.data))) * 0.95
	}
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		width, height := max(1, int(float64(config.Width)*scale)), max(1, int(float64(config.Height)*scale))
		var b bytes.Buffer
		if small := shrink(whole, width, height); p.format == formatJPEG {
			err = jpeg.Encode(&b, small, &jpeg.Options{Quality: jpegQuality})
		} else {
			err = png.Encode(&b, small)
		}
		if err != nil {
			return nil, err
		}
		if b.Len() <= maxBytes {
			return &picture{format: p.format, width: uint32(width), height: uint32(height), data: b.Bytes()}, nil
		}
		if width == 1 && height == 1 {
			return nil, refuse(CodeInvalidRequest, "no picture is as small as max_bytes")
		}
		scale *= min(0.9, math.Sqrt(float64(maxBytes)/float64(b.Len()))*0.95)
	}
}

// shrink makes each pixel the average of those that it stands for.
func shrink(from image.Image, width, height int) image.Image {
	b := from.Bounds()
	to := image.NewRGBA(image.Rect(0, 0, width, height))
	for y := range height {
		y0, y1 := b.Min.Y+y*b.Dy()/height, b.Min.Y+(y+1)*b.Dy()/height
		for x := range width {
			x0, x1 := b.Min.X+x*b.Dx()/width, b.Min.X+(x+1)*b.Dx()/width
			var r, g, bl, a, n uint64
			for v := y0; v < max(y1, y0+1); v++ {
				for u := x0; u < max(x1, x0+1); u++ {
					cr, cg, cb, ca := from.At(u, v).RGBA()
					r, g, bl, a, n = r+uint64(cr), g+uint64(cg), bl+uint64(cb), a+uint64(ca), n+1
				}
			}
			to.SetRGBA(x, y, color.RGBA{uint8(r / n >> 8), uint8(g / n >> 8), uint8(bl / n >> 8), uint8(a / n >> 8)})
		}
	}
	return to
}
