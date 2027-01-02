// SPDX-License-Identifier: Apache-2.0

package wire

import (
	"errors"
	"log/slog"

	pylonv1 "github.com/Work-Fort/Proto/gen/go/workfort/pylon/v1"
	protowire "github.com/Work-Fort/Proto/wire"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

// MaintenanceNotices are the notices in Pylon's GET /api/services answer, which are for
// the caller alone. Each is decoded and written again, so the shell gets the fields of a
// MaintenanceNotice and nothing else. One that can't be read is left out: it hides
// neither the others nor the services.
func MaintenanceNotices(o Object) []domain.MaintenanceNotice {
	raw, _ := o["maintenance_notices"].([]any)
	var out []domain.MaintenanceNotice
	for _, v := range raw {
		var n pylonv1.MaintenanceNotice
		var b []byte
		fields, ok := v.(map[string]any)
		err := errors.New("not a notice")
		if ok {
			err = Object(fields).into(&n)
		}
		if err == nil && (n.Id == "" || n.Issuer == "" || n.Revision == 0) {
			err = errors.New("it has no id, issuer or revision")
		}
		if err == nil {
			b, err = protowire.Marshal(&n)
		}
		if err != nil {
			slog.Warn("ignoring a maintenance notice", "error", err)
			continue
		}
		out = append(out, b)
	}
	return out
}

// DismissMaintenanceNotice checks the shell's DismissMaintenanceNoticeRequest and writes it
// again for Pylon. It never says who dismisses: Pylon knows that from the token.
func DismissMaintenanceNotice(body []byte) ([]byte, error) {
	var r pylonv1.DismissMaintenanceNoticeRequest
	if err := decode(body, &r); err != nil {
		return nil, err
	}
	if r.Issuer == "" || r.Revision == 0 {
		return nil, errors.New("issuer and revision are required")
	}
	return protowire.Marshal(&r)
}
