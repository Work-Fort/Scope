// SPDX-License-Identifier: Apache-2.0

package wire

import (
	"strings"

	sentinelv1 "github.com/Work-Fort/Proto/gen/go/workfort/sentinel/v1"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

// ClientReport is what the app says about itself to a fort's Sentinel. Whose it is and
// when it came are Sentinel's to say, so the message has no field for them.
func ClientReport(id string, c domain.Client) ([]byte, error) {
	r := &sentinelv1.ReportConnectedClientRequest{ClientId: id, ClientPlatform: c.Platform,
		ClientVersion: strings.TrimPrefix(c.Version, "v"), OsVersion: c.OSVersion}
	if c.Channel != "" {
		r.InstallChannel = &c.Channel
	}
	if !c.CheckedAt.IsZero() { // without a check nothing is known
		r.VersionCheckedAt = At(c.CheckedAt)
		switch c.Currency {
		case domain.UpToDate:
			r.VersionCurrency = sentinelv1.UpdateCurrency_UPDATE_CURRENCY_UP_TO_DATE
		case domain.UpdateAvailable:
			r.VersionCurrency = sentinelv1.UpdateCurrency_UPDATE_CURRENCY_UPDATE_AVAILABLE
		}
	}
	return Encode(r)
}
