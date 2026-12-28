// SPDX-License-Identifier: Apache-2.0

package desktop

import (
	"bytes"
	_ "embed"
	"encoding/binary"
	"image/color"
	"image/png"
)

// Copies of src-tauri/icons/tray, whose generate.py draws them. macOS tints the
// template for its menu bar.
var (
	//go:embed icons/tray-64.png
	regularPNG []byte
	//go:embed icons/tray-template-64.png
	templatePNG []byte
)

// icoOf puts a PNG in the bitmap form of an .ico, which every Windows reads.
func icoOf(data []byte) ([]byte, error) {
	img, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	w, h := img.Bounds().Dx(), img.Bounds().Dy()
	mask := (w + 31) / 32 * 4 * h // unused: the pixels have alpha
	size := 40 + w*h*4 + mask
	var b bytes.Buffer
	put := func(v ...any) {
		for _, v := range v {
			binary.Write(&b, binary.LittleEndian, v)
		}
	}
	put(uint16(0), uint16(1), uint16(1))
	put(uint8(w), uint8(h), uint8(0), uint8(0), uint16(1), uint16(32), uint32(size), uint32(22))
	put(uint32(40), int32(w), int32(2*h), uint16(1), uint16(32), uint32(0), uint32(w*h*4+mask), int32(0), int32(0), uint32(0), uint32(0))
	for y := h - 1; y >= 0; y-- { // bottom up
		for x := range w {
			c := color.NRGBAModel.Convert(img.At(img.Bounds().Min.X+x, img.Bounds().Min.Y+y)).(color.NRGBA)
			b.Write([]byte{c.B, c.G, c.R, c.A})
		}
	}
	b.Write(make([]byte, mask))
	return b.Bytes(), nil
}
