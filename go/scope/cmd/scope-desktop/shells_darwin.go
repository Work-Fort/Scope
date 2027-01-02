// SPDX-License-Identifier: Apache-2.0

//go:build desktop

package main

import (
	"os/user"
	"slices"
	"strconv"

	"github.com/Work-Fort/Scope/go/scope/internal/shellbridge"
)

// shellIdentity knows the admins of a Mac. There is no sudo approver for macOS.
type shellIdentity struct{}

func (shellIdentity) Approval(uint32) shellbridge.Approval { return shellbridge.CannotApprove }

func (shellIdentity) Privileged(uid uint32) (bool, error) {
	u, err := user.LookupId(strconv.FormatUint(uint64(uid), 10))
	if err != nil {
		return false, err
	}
	groups, err := u.GroupIds()
	// wheel and admin.
	return uid == 0 || slices.Contains(groups, "0") || slices.Contains(groups, "80"), err
}
