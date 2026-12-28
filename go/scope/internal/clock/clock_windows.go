// SPDX-License-Identifier: Apache-2.0

package clock

import (
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	kernel32         = windows.NewLazySystemDLL("kernel32.dll")
	getLocaleInfo    = kernel32.NewProc("GetLocaleInfoEx")
	getDynamicZone   = kernel32.NewProc("GetDynamicTimeZoneInformation")
	toLocal          = kernel32.NewProc("SystemTimeToTzSpecificLocalTimeEx")
	fileToSystemTime = kernel32.NewProc("FileTimeToSystemTime")
	systemToFileTime = kernel32.NewProc("SystemTimeToFileTime")
)

const localeTimeFormat = 0x1003 // LOCALE_STIMEFORMAT

// HourCycle is "h23", "h12" or "" when the system doesn't say.
func HourCycle() string {
	var b [128]uint16
	if n, _, _ := getLocaleInfo.Call(0, localeTimeFormat, uintptr(unsafe.Pointer(&b)), uintptr(len(b))); n == 0 {
		return ""
	}
	return fromLDML(windows.UTF16ToString(b[:]))
}

// dynamicZone is DYNAMIC_TIME_ZONE_INFORMATION. We only pass it on.
type dynamicZone struct {
	bias         int32
	standardName [32]uint16
	standardDate windows.Systemtime
	standardBias int32
	daylightName [32]uint16
	daylightDate windows.Systemtime
	daylightBias int32
	key          [128]uint16
	noDaylight   uint8
}

// system goes by the rules of each year, which Windows Update brings. Go's
// time.Local has the current year's only.
func system() (at func(int64) int, name string) {
	z := &dynamicZone{}
	if r, _, _ := getDynamicZone.Call(uintptr(unsafe.Pointer(z))); uint32(r) == 0xFFFFFFFF {
		return nil, ""
	}
	return func(unix int64) int {
		file := syscall.NsecToFiletime(unix * 1e9)
		var utc, local windows.Systemtime
		var out syscall.Filetime
		fileToSystemTime.Call(uintptr(unsafe.Pointer(&file)), uintptr(unsafe.Pointer(&utc)))
		toLocal.Call(uintptr(unsafe.Pointer(z)), uintptr(unsafe.Pointer(&utc)), uintptr(unsafe.Pointer(&local)))
		systemToFileTime.Call(uintptr(unsafe.Pointer(&local)), uintptr(unsafe.Pointer(&out)))
		return int((out.Nanoseconds()/1e9 - unix) / 60)
	}, ""
}
