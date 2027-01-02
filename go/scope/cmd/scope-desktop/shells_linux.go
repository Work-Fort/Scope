// SPDX-License-Identifier: Apache-2.0

//go:build desktop

package main

import (
	"github.com/Work-Fort/Scope/go/scope/internal/shellbridge"
	"github.com/Work-Fort/Scope/go/scope/internal/sudoapprover"
)

// shellIdentity asks the sudo approver's config what accounts may do. Nothing is kept.
type shellIdentity struct{}

func (shellIdentity) Approval(uid uint32) shellbridge.Approval {
	r, err := sudoapprover.RightsOf(uid)
	switch {
	case err != nil:
		return shellbridge.ApprovalUnknown
	case r.Approves:
		return shellbridge.CanApprove
	}
	return shellbridge.CannotApprove
}

func (shellIdentity) Privileged(uid uint32) (bool, error) {
	r, err := sudoapprover.RightsOf(uid)
	return r.Root, err
}
