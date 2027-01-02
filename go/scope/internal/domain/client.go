// SPDX-License-Identifier: Apache-2.0

package domain

import "time"

// Currency says whether this app is the newest version.
type Currency int

const (
	// CurrencyUnknown: nobody looked yet, or the last look didn't work. It is never the
	// same as up to date.
	CurrencyUnknown Currency = iota
	UpToDate
	UpdateAvailable
)

// Client is the app that runs here, as it tells the user's forts. Empty fields aren't
// known.
type Client struct {
	// Platform is linux, macos, windows or android.
	Platform string
	// Version is the one that runs, which needn't be the one that is installed by now.
	Version   string
	OSVersion string
	// Channel is where the app was installed from, such as aur or play-store.
	Channel  string
	Currency Currency
	// CheckedAt is when the app last looked for a newer version; zero: never.
	CheckedAt time.Time
}
