// SPDX-License-Identifier: Apache-2.0

package wire

import (
	"errors"

	pylonv1 "github.com/Work-Fort/Proto/gen/go/workfort/pylon/v1"
	protowire "github.com/Work-Fort/Proto/wire"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

// PreviewRequest asks Pylon for a Live Design preview: for a frame on parentOrigin, or
// without one for a client that reads it through Pylon's relay.
func PreviewRequest(ref, parentOrigin string) ([]byte, error) {
	return protowire.Marshal(&pylonv1.CreatePreviewRequest{PreviewRef: ref, ParentOrigin: parentOrigin})
}

// Preview decodes Pylon's answer to it. The errors don't quote the answer, which can hold
// a ticket.
func Preview(body []byte) (domain.Preview, error) {
	var p pylonv1.CreatePreviewResponse
	o, err := ParseObject(body)
	if err == nil {
		err = o.into(&p)
	}
	if err != nil || p.PreviewId == "" || p.ExpiresAt == nil || p.ExpiresAt.CheckValid() != nil {
		return domain.Preview{}, errors.New("unreadable preview")
	}
	return domain.Preview{ID: p.PreviewId, Origin: p.Origin, LaunchURL: p.LaunchUrl, Expires: p.ExpiresAt.AsTime()}, nil
}

// PreviewSource is the CSP source of the fort's previews in Pylon's GET /api/services
// answer, or "" when it has none or one that is too wide.
func PreviewSource(o Object) string {
	var l pylonv1.ServiceList
	if (Object{"preview_origin_pattern": o["preview_origin_pattern"]}).into(&l) != nil {
		return ""
	}
	return domain.PreviewSource(l.PreviewOriginPattern)
}
