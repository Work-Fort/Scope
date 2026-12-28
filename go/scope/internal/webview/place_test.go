// SPDX-License-Identifier: Apache-2.0

package webview

import "testing"

func TestSize(t *testing.T) {
	for _, x := range []struct {
		o    Options
		w, h int
	}{
		{Options{}, 1200, 800},
		{Options{Width: 500, Height: 400}, 500, 400},
		{Options{Width: 500, Height: 400, Place: &Geometry{Width: 640, Height: 480}}, 640, 480},
		{Options{Width: 500, Height: 400, Place: &Geometry{X: 1}}, 500, 400},
		{Options{MinWidth: 375, MinHeight: 600, Place: &Geometry{Width: 10, Height: 700}}, 375, 700},
	} {
		if w, h := x.o.size(); w != x.w || h != x.h {
			t.Errorf("%+v: %dx%d", x.o, w, h)
		}
	}
}
