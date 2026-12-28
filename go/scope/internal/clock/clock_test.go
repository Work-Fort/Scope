// SPDX-License-Identifier: Apache-2.0

package clock

import (
	"encoding/json"
	"reflect"
	"runtime"
	"testing"
	"time"
)

func TestPatterns(t *testing.T) {
	for _, x := range []struct {
		read     func(string) string
		in, want string
	}{
		{fromLDML, "h:mm a", "h12"}, {fromLDML, "HH:mm", "h23"}, {fromLDML, "K:mm a", "h12"}, {fromLDML, "kk:mm", "h23"},
		{fromLDML, "HH'h'mm", "h23"}, {fromLDML, "h 'o''clock' a", "h12"}, {fromLDML, "tt hh:mm:ss", "h12"}, {fromLDML, "'HH'", ""}, {fromLDML, "", ""},
		{fromStrftime, "%H:%M:%S", "h23"}, {fromStrftime, "%T", "h23"}, {fromStrftime, "%r", "h12"}, {fromStrftime, "%-I:%M %p", "h12"},
		{fromStrftime, "%OH:%OM", "h23"}, {fromStrftime, "%%H", ""}, {fromStrftime, "%M:%S", ""}, {fromStrftime, "%", ""}, {fromStrftime, "", ""},
		{fromGNOME, "'24h'\n", "h23"}, {fromGNOME, "'12h'", "h12"}, {fromGNOME, "'auto'", ""},
	} {
		if got := x.read(x.in); got != x.want {
			t.Errorf("%q: %q, want %q", x.in, got, x.want)
		}
	}
	if !isGNOME("ubuntu:GNOME") || isGNOME("KDE") || isGNOME("") {
		t.Error("isGNOME")
	}
}

func TestFixedZone(t *testing.T) {
	for east, want := range map[int]string{-360: "Etc/GMT+6", 60: "Etc/GMT-1", 0: "Etc/GMT", 840: "Etc/GMT-14", -720: "Etc/GMT+12",
		330: "+05:30", -210: "-03:30", -780: "-13:00"} {
		if got := fixedZone(east); got != want {
			t.Errorf("%d: %q, want %q", east, got, want)
		}
	}
}

func TestChanges(t *testing.T) {
	const spring, autumn = 1_772_960_400, 1_793_520_000
	got := changes(rangeStart, autumn+day, func(at int64) int {
		if at >= spring && at < autumn {
			return 630
		}
		return 660
	})
	if want := []Offset{{rangeStart * 1000, 660}, {spring * 1000, 630}, {autumn * 1000, 660}}; !reflect.DeepEqual(got, want) {
		t.Errorf("%v, want %v", got, want)
	}
}

func TestZoneName(t *testing.T) {
	for _, x := range [][3]string{
		{"", "/usr/share/zoneinfo/America/Edmonton", "America/Edmonton"},
		{"", "/var/db/timezone/zoneinfo/America/Edmonton", "America/Edmonton"},
		{"", "../usr/share/zoneinfo/posix/Europe/Berlin", "Europe/Berlin"},
		{"", "/etc/foo", ""}, {":Asia/Tokyo", "x/zoneinfo/Europe/Berlin", "Asia/Tokyo"}, {"/a/b", "", ""},
	} {
		if got := zoneName(x[0], x[1]); got != x[2] {
			t.Errorf("%q: %q", x, got)
		}
	}
}

// The system's own answer, and a change of it while the app runs.
func TestReadZone(t *testing.T) {
	if z := ReadZone(); z == nil || len(z.Offsets) == 0 || z.Offsets[0].From != rangeStart*1000 || z.FixedZone != fixedZone(z.SystemOffsetMinutes) {
		t.Fatalf("%+v", z)
	}
	if runtime.GOOS == "windows" {
		return
	}
	t.Setenv("TZ", "Asia/Tokyo")
	b, _ := json.Marshal(ReadZone())
	var got map[string]any
	json.Unmarshal(b, &got)
	delete(got, "untilUtcMs")
	want := map[string]any{"systemOffsetMinutes": 540.0, "systemZone": "Asia/Tokyo", "fixedZone": "Etc/GMT-9",
		"offsets": []any{map[string]any{"fromUtcMs": 1577836800000.0, "offsetMinutes": 540.0}}}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("%s", b)
	}
	t.Setenv("TZ", "Europe/Berlin")
	z := ReadZone()
	if len(z.Offsets) < 10 {
		t.Errorf("Berlin: %+v", z)
	}
	at, _ := system()
	for _, o := range z.Offsets[1:] {
		if s := o.From / 1000; at(s) != o.Minutes || at(s-1) == o.Minutes {
			t.Errorf("no change at %v", time.UnixMilli(o.From).UTC())
		}
	}
}

func TestHourCycle(t *testing.T) {
	if got := HourCycle(); got != "" && got != "h12" && got != "h23" {
		t.Error(got)
	}
	if runtime.GOOS == "linux" {
		t.Setenv("XDG_CURRENT_DESKTOP", "")
		t.Setenv("LC_ALL", "C")
		if got := HourCycle(); got != "h23" {
			t.Errorf("the C locale: %q", got)
		}
	}
}
