// SPDX-License-Identifier: Apache-2.0

//go:build !windows

package clock

import (
	"os"
	"time"
)

func system() (at func(int64) int, name string) {
	tz := os.Getenv("TZ")
	where, err := load(tz)
	if err != nil {
		return nil, ""
	}
	link, _ := os.Readlink("/etc/localtime")
	return func(unix int64) int {
		_, seconds := time.Unix(unix, 0).In(where).Zone()
		return seconds / 60
	}, zoneName(tz, link)
}
