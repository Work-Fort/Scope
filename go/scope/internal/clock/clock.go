// SPDX-License-Identifier: Apache-2.0

// Package clock reads the system's clock format and time zone, for the shell in a
// desktop WebView. The engines go by their own: WebKitGTK shows 12 hours to most, and
// its time-zone rules can lag behind the system's. The answers are those of
// src-tauri/src/hour_cycle.rs and time_zone.rs.
package clock

import (
	"fmt"
	"os"
	"strings"
	"time"
)

// Zone is what web/shell/src/lib/time-zone.ts compares the WebView with.
type Zone struct {
	// SystemOffsetMinutes is the current offset, east of UTC.
	SystemOffsetMinutes int `json:"systemOffsetMinutes"`
	// SystemZone is the IANA name, or null when it isn't known (Windows).
	SystemZone *string `json:"systemZone"`
	// FixedZone is the current offset as a zone that Intl takes.
	FixedZone string `json:"fixedZone"`
	// Offsets are oldest first and never empty; they cover the time to UntilUTC.
	Offsets  []Offset `json:"offsets"`
	UntilUTC int64    `json:"untilUtcMs"`
}

// Offset applies from From until the next one.
type Offset struct {
	From    int64 `json:"fromUtcMs"`
	Minutes int   `json:"offsetMinutes"`
}

const (
	day        = 24 * 60 * 60
	rangeStart = 1_577_836_800 // 2020-01-01T00:00:00Z
	rangeAhead = 731 * day     // two years, with a leap day
)

// ReadZone reads the zone anew each time, as the user can change it while the app
// runs. nil: it can't be read.
func ReadZone() *Zone {
	at, name := system()
	if at == nil {
		return nil
	}
	now := time.Now().Unix()
	z := &Zone{SystemOffsetMinutes: at(now), FixedZone: fixedZone(at(now)), Offsets: changes(rangeStart, now+rangeAhead, at), UntilUTC: (now + rangeAhead) * 1000}
	if name != "" {
		z.SystemZone = &name
	}
	return z
}

// changes looks at one time a day, then for the second of a change. An offset of
// less than a day could be missed.
func changes(start, end int64, at func(int64) int) []Offset {
	offset := at(start)
	out := []Offset{{start * 1000, offset}}
	for from := start; from < end; {
		to := min(from+day, end)
		if next := at(to); next != offset {
			before, after := from, to
			for after-before > 1 {
				if middle := before + (after-before)/2; at(middle) == offset {
					before = middle
				} else {
					after = middle
				}
			}
			out = append(out, Offset{after * 1000, next})
			offset = next
		}
		from = to
	}
	return out
}

// fixedZone: Etc/GMT names have the opposite sign and only whole hours from -12 to 14.
func fixedZone(east int) string {
	hours := east / 60
	switch {
	case east == 0:
		return "Etc/GMT"
	case east%60 == 0 && hours >= -12 && hours <= 14:
		return fmt.Sprintf("Etc/GMT%+d", -hours)
	}
	sign := '+'
	if east < 0 {
		sign, east = '-', -east
	}
	return fmt.Sprintf("%c%02d:%02d", sign, east/60, east%60)
}

// zoneName: the name in TZ, or where /etc/localtime leads. Else "".
func zoneName(tz, link string) string {
	if tz = strings.TrimPrefix(tz, ":"); tz != "" {
		if strings.Contains(tz, "/") && !strings.HasPrefix(tz, "/") {
			return tz
		}
		return ""
	}
	_, name, _ := strings.Cut(link, "zoneinfo/")
	return strings.TrimPrefix(strings.TrimPrefix(name, "posix/"), "right/")
}

// load reads the system's tzdata. Go's time.Local is read once in a process.
func load(tz string) (*time.Location, error) {
	switch name := strings.TrimPrefix(tz, ":"); {
	case tz == "":
	case strings.HasPrefix(name, "/"):
		b, err := os.ReadFile(name)
		if err != nil {
			return nil, err
		}
		return time.LoadLocationFromTZData("", b)
	default:
		return time.LoadLocation(name)
	}
	b, err := os.ReadFile("/etc/localtime")
	if os.IsNotExist(err) {
		return time.UTC, nil // as libc
	}
	if err != nil {
		return nil, err
	}
	return time.LoadLocationFromTZData("", b)
}

// fromLDML reads an ICU (macOS) or Windows time pattern. Text in quotes is literal.
func fromLDML(pattern string) string {
	quoted, out := false, ""
	for _, c := range pattern {
		switch {
		case c == '\'':
			quoted = !quoted
		case quoted:
		case c == 'h' || c == 'K':
			return "h12"
		case c == 'H' || c == 'k':
			out = "h23"
		}
	}
	return out
}

// fromStrftime reads a locale's time format.
func fromStrftime(format string) string {
	out := ""
	for {
		var ok bool
		if _, format, ok = strings.Cut(format, "%"); !ok {
			return out
		}
		format = strings.TrimLeft(format, "-_0^#EO")
		if format == "" {
			return out
		}
		switch format[0] {
		case 'I', 'l', 'r', 'p', 'P':
			return "h12"
		case 'H', 'k', 'R', 'T':
			out = "h23"
		}
		format = format[1:]
	}
}

// fromGNOME reads what gsettings prints.
func fromGNOME(value string) string {
	switch strings.Trim(strings.TrimSpace(value), `'"`) {
	case "24h":
		return "h23"
	case "12h":
		return "h12"
	}
	return ""
}

func isGNOME(desktops string) bool {
	for d := range strings.SplitSeq(desktops, ":") {
		if strings.EqualFold(d, "GNOME") {
			return true
		}
	}
	return false
}
