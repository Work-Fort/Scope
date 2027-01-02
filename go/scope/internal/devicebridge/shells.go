// SPDX-License-Identifier: Apache-2.0

package devicebridge

import (
	"context"
	"errors"
	"slices"
)

// The accounts that commands in shells can run as. Only the user chooses one. What they
// mean is up to Shells, and the fort doesn't hear of it.
const (
	// ShellSeparate is an account of its own, without any rights of the user's.
	ShellSeparate = "separate"
	// ShellOwnUnlessApprover is the user's own account while it can't approve sudo requests.
	ShellOwnUnlessApprover = "own_unless_approver"
	// ShellOwn is the user's own account, always. It is never chosen for the user.
	ShellOwn = "own"
)

var shellAccounts = []string{ShellSeparate, ShellOwnUnlessApprover, ShellOwn}

// Values of LocalDevice.Problem.
const (
	// ShellUnavailable: the chosen account doesn't work, so no command can run.
	ShellUnavailable = "not_available"
	// ShellNotWithAccount: the chosen account doesn't have this shell.
	ShellNotWithAccount = "not_with_account"
	// ShellNoStart: it didn't start the last time. The fort still has it, to try again.
	ShellNoStart = "no_start"
)

// usable is false for a device that nothing could be done with: the fort doesn't get it.
func (d LocalDevice) usable() bool {
	return d.Problem != ShellUnavailable && d.Problem != ShellNotWithAccount
}

// ShellState is what the user can choose from, for all shells.
type ShellState struct {
	// Account is the chosen one, or "".
	Account string `json:"account"`
	// Default is what is chosen for a user who turns shells on without choosing. "": they
	// have to choose.
	Default string `json:"default"`
	// Allowed are the accounts that can be chosen now.
	Allowed []string `json:"allowed"`
	// Separate is that account's state: "ready", "not_set_up", "not_answering" or "unsafe".
	Separate string `json:"separate"`
	// Approver is whether the user's own account can approve sudo: "yes", "no" or "unknown".
	Approver string `json:"approver"`
	// InstallCommand sets up the separate account; Windows says in which kind of shell.
	InstallCommand string `json:"install_command"`
	Windows        bool   `json:"windows"`
}

// Shells are the shells of this computer.
type Shells interface {
	Transport
	// SetAccount chooses whom commands run as. It returns once every job of another
	// account has ended.
	SetAccount(account string)
	// State is what Check found last, without Account.
	State() ShellState
	Check(ctx context.Context) ShellState
}

var (
	errNoShells = errors.New("this version of the app shares no shells on this system")
	// ErrShellAccount: the user has to choose another account first.
	ErrShellAccount = errors.New("commands can't run as the chosen account on this computer")
)

// nothing is a Transport without devices.
type nothing struct{}

func (nothing) List() ([]LocalDevice, error)                          { return nil, nil }
func (nothing) Open(context.Context, string) (Link, error)            { return nil, ErrNotAttached }
func (nothing) HeldByOther(string) (by Holder, held bool, known bool) { return Holder{}, false, false }

// endShellsLocked ends the use of every shell, also when it stays on: with another account
// it is another one. s.mu is held.
func (s *shared) endShellsLocked() {
	for id, g := range s.gates {
		if kindOf(id) == ShellKind {
			g.end()
			delete(s.gates, id)
		}
	}
}

// shellState is for the status, which adds the account.
func (b *Bridge) shellState() *ShellState {
	if b.shells == nil {
		return nil
	}
	s := b.shells.State()
	return &s
}

// CheckShells looks again at what the user can choose from.
func (b *Bridge) CheckShells(ctx context.Context) (Status, error) {
	if b.shells == nil {
		return b.Status(), errNoShells
	}
	b.shells.Check(ctx)
	now := b.shellState()
	b.shared.change(func(st *Status) { st.Shells = now })
	b.Rescan()
	return b.Status(), nil
}

// SetShellAccount ends what runs in the shells, and their leases, if the account is another
// one. Shells stay on or off.
func (b *Bridge) SetShellAccount(ctx context.Context, account string) (Status, error) {
	s, err := b.CheckShells(ctx)
	if err != nil {
		return s, err
	}
	if !slices.Contains(s.Shells.Allowed, account) {
		return s, ErrShellAccount
	}
	return b.set(true, func(w *switches) { w.account = account })
}

// ShellAccount is the one that commands run as if shells are turned on now: the chosen one
// and no other, or the default when none was chosen. ErrShellAccount: the user has to choose.
func (b *Bridge) ShellAccount(ctx context.Context) (string, error) {
	s, err := b.CheckShells(ctx)
	if err != nil {
		return "", err
	}
	account := s.Shells.Account
	if account == "" {
		account = s.Shells.Default
	}
	if !slices.Contains(s.Shells.Allowed, account) {
		return "", ErrShellAccount
	}
	return account, nil
}

func (b *Bridge) setShellsEnabled(ctx context.Context, on bool) (Status, error) {
	if !on {
		return b.set(false, func(w *switches) { w.shells = false })
	}
	account, err := b.ShellAccount(ctx)
	if err != nil {
		return b.Status(), err
	}
	return b.set(true, func(w *switches) { w.shells, w.account = true, account })
}
