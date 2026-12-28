// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"errors"
	"fmt"
	"os/user"
	"strconv"
)

// Account is a Linux account.
type Account struct {
	UID  uint32
	Name string
}

// Accounts looks accounts up on the machine. Nothing is cached: each call asks again, so
// that a removed group membership counts at once. No account is nil without an error.
type Accounts interface {
	ByUID(uid uint32) (*Account, error)
	ByName(name string) (*Account, error)
	// Groups are the names of all groups the account is in now, its primary one included.
	Groups(a Account) ([]string, error)
	GroupExists(name string) (bool, error)
	// DirectUse says how someone other than root could use the account directly, one text
	// for each way. Whatever can't be found out counts as one.
	DirectUse(a Account) []string
}

// SystemAccounts are the accounts of this machine, through NSS.
type SystemAccounts struct{}

var errNoNSS = errors.New("this program was built without cgo, so it can't look up accounts")

func account(u *user.User, err error) (*Account, error) {
	var noName user.UnknownUserError
	var noID user.UnknownUserIdError
	switch {
	case !nss:
		return nil, errNoNSS
	case errors.As(err, &noName), errors.As(err, &noID):
		return nil, nil
	case err != nil:
		return nil, err
	}
	uid, err := strconv.ParseUint(u.Uid, 10, 32)
	if err != nil {
		return nil, err
	}
	return &Account{uint32(uid), u.Username}, nil
}

func (SystemAccounts) ByUID(uid uint32) (*Account, error) {
	a, err := account(user.LookupId(strconv.FormatUint(uint64(uid), 10)))
	if err != nil {
		return nil, fmt.Errorf("user %d: %w", uid, err)
	}
	return a, nil
}

func (SystemAccounts) ByName(name string) (*Account, error) {
	a, err := account(user.Lookup(name))
	if err != nil {
		return nil, fmt.Errorf("user %s: %w", name, err)
	}
	return a, nil
}

func (s SystemAccounts) Groups(a Account) ([]string, error) {
	fail := func(err error) ([]string, error) { return nil, fmt.Errorf("groups of %s: %w", a.Name, err) }
	u, err := user.Lookup(a.Name)
	now, err := account(u, err)
	if err != nil {
		return fail(err)
	}
	if now == nil || now.UID != a.UID {
		return fail(errors.New("no such account"))
	}
	ids, err := u.GroupIds()
	if err != nil {
		return fail(err)
	}
	names := make([]string, 0, len(ids)+1)
	for _, id := range append(ids, u.Gid) {
		// A group without a name can't be one of those we look for, except root's, whatever
		// it is called.
		if id == "0" {
			names = append(names, "root")
		}
		g, err := user.LookupGroupId(id)
		var none user.UnknownGroupIdError
		switch {
		case errors.As(err, &none):
			names = append(names, "#"+id)
		case err != nil:
			return fail(err)
		default:
			names = append(names, g.Name)
		}
	}
	return names, nil
}

func (SystemAccounts) GroupExists(name string) (bool, error) {
	if !nss {
		return false, errNoNSS
	}
	_, err := user.LookupGroup(name)
	var none user.UnknownGroupError
	if errors.As(err, &none) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("group %s: %w", name, err)
	}
	return true, nil
}

func (SystemAccounts) DirectUse(a Account) []string { return loginProblems(a, systemSources()) }
