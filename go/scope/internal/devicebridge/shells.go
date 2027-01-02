// SPDX-License-Identifier: Apache-2.0

package devicebridge

import (
	"context"
	"errors"
	"maps"
	"net/http"
	"slices"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// Who may use a shell is decided on this computer, in a window that runs nothing of a fort's
// (cmd/scope-desktop/shellwindow.go). The page of the main window also runs the interfaces of
// the fort's services, with the user's session: it could turn on a shell, or add an agent to
// Hive's list, without the user. So it can only take rights away, and Hive's list alone lets
// nobody in: a stream is opened only for a recipient that the user confirmed here, for this
// shell and this fort.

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
	// ErrOwnWindow: the main window's page asked for what only the user may do.
	ErrOwnWindow = errors.New("only the app's own window can share a shell")
	// ErrShellFort: shells are shared with another fort, or with none.
	ErrShellFort = errors.New("shells are not shared with this Fort")
	// ErrNobody: a shell is shared with somebody.
	ErrNobody = errors.New("nobody was chosen")

	// errRecipient: the fort leased a shell to somebody that the user didn't confirm.
	errRecipient = errors.New("the user didn't allow this recipient")
)

// Recipient is an agent, or every member of a team, that may use a shell.
type Recipient struct {
	// Kind is "agent" or "team".
	Kind string `json:"kind"`
	ID   string `json:"id"`
}

const (
	agentRecipient = "agent"
	teamRecipient  = "team"
)

// Valid is false for what names nobody.
func (r Recipient) Valid() bool {
	return r.ID != "" && (r.Kind == agentRecipient || r.Kind == teamRecipient)
}

// SharedShell is a shell that is on, and who may use it.
type SharedShell struct {
	LocalID    string      `json:"local_id"`
	Label      string      `json:"label"`
	Recipients []Recipient `json:"recipients"`
}

// nothing is a Transport without devices.
type nothing struct{}

func (nothing) List() ([]LocalDevice, error)                          { return nil, nil }
func (nothing) Open(context.Context, string) (Link, error)            { return nil, ErrNotAttached }
func (nothing) HeldByOther(string) (by Holder, held bool, known bool) { return Holder{}, false, false }

// endShellsLocked ends the use of every shell, also when it stays on: with another account
// it is another one. s.mu is held.
func (s *shared) endShellsLocked() {
	s.endLocked(func(id string) bool { return kindOf(id) == ShellKind })
}

// endLocked ends the use of some devices, which stay on. s.mu is held.
func (s *shared) endLocked(which func(localID string) bool) {
	for id, g := range s.gates {
		if which(id) {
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

// forgetShells turns off all shells, also each by itself, and who may use them.
func (w *switches) forgetShells() {
	maps.DeleteFunc(w.enabled, func(id string, _ bool) bool { return kindOf(id) == ShellKind })
	w.shells, w.shellFort, w.shellUsers = false, "", map[string][]Recipient{}
}

// switchesNow has maps that are replaced, never changed.
func (b *Bridge) switchesNow() switches {
	b.shared.mu.Lock()
	defer b.shared.mu.Unlock()
	return b.shared.switches
}

// CheckShellFort turns off the shells when the fort isn't the one that the user shared them
// with, also when only its address is another one.
func (b *Bridge) CheckShellFort() {
	if w := b.switchesNow(); w.shellFort == "" || w.shellFort == b.fortID() {
		return
	}
	if _, err := b.set(false, (*switches).forgetShells); err != nil {
		b.log.Warn("device bridge: the shells are off, but that was not saved", "error", err)
	}
}

// AllowsShellAccount looks again whether commands can run as an account.
func (b *Bridge) AllowsShellAccount(ctx context.Context, account string) error {
	s, err := b.CheckShells(ctx)
	if err == nil && !slices.Contains(s.Shells.Allowed, account) {
		err = ErrShellAccount
	}
	return err
}

// ShellsSharedWith are the shells that ShareShells turns on again with that fort, also those
// that aren't there now.
func (b *Bridge) ShellsSharedWith(fort string) []SharedShell {
	w, out := b.switchesNow(), []SharedShell{}
	if fort == "" || w.shellFort != fort {
		return out
	}
	labels := map[string]string{}
	for _, d := range b.Status().Devices {
		labels[d.LocalID] = d.Label
	}
	for _, id := range slices.Sorted(maps.Keys(w.enabled)) {
		if kindOf(id) != ShellKind {
			continue
		}
		label := labels[id]
		if label == "" {
			label = id[len(shellPrefix):]
		}
		out = append(out, SharedShell{id, label, append([]Recipient{}, w.shellUsers[id]...)})
	}
	return out
}

// ShellRecipients are those that the user confirmed for a shell and that fort.
func (b *Bridge) ShellRecipients(fort, localID string) []Recipient {
	w := b.switchesNow()
	if fort == "" || w.shellFort != fort {
		return []Recipient{}
	}
	return append([]Recipient{}, w.shellUsers[localID]...)
}

// ShareShells is the user's "Save" in the app's own window: shells go on with fort, which has to
// be the one of the bridge, and commands run as account. Another account ends what runs in the
// shells, and their leases. Shells that were shared with another fort stay off.
func (b *Bridge) ShareShells(ctx context.Context, fort, account string) (Status, error) {
	if err := b.AllowsShellAccount(ctx, account); err != nil {
		return b.Status(), err
	}
	if fort == "" || fort != b.fortID() {
		return b.Status(), ErrShellFort
	}
	s, err := b.set(true, func(w *switches) {
		if w.shellFort != fort {
			w.forgetShells()
		}
		w.shells, w.shellFort, w.account = true, fort, account
	})
	b.CheckShellFort() // it may have moved meanwhile
	return s, err
}

// ShareShell is the user's "Add" in the app's own window: a shell goes on, for those who are
// allowed already and for more.
func (b *Bridge) ShareShell(fort, localID string, more []Recipient) (Status, error) {
	s := b.Status()
	if kindOf(localID) != ShellKind || !slices.ContainsFunc(s.Devices, func(d DeviceStatus) bool { return d.LocalID == localID }) {
		return s, ErrNotAttached
	}
	if slices.ContainsFunc(more, func(r Recipient) bool { return !r.Valid() }) {
		return s, ErrNobody
	}
	var refused error
	s, err := b.set(true, func(w *switches) {
		if !w.kind(ShellKind) || fort == "" || w.shellFort != fort {
			refused = ErrShellFort
			return
		}
		users := slices.Clone(w.shellUsers[localID])
		for _, r := range more {
			if !slices.Contains(users, r) {
				users = append(users, r)
			}
		}
		if len(users) == 0 {
			refused = ErrNobody
			return
		}
		w.shellUsers[localID], w.enabled[localID] = users, true
	})
	return s, errors.Join(refused, err)
}

// RemoveShellRecipients takes a shell away from some, and ends its use at once if one of them
// has it. The shell stays on.
func (b *Bridge) RemoveShellRecipients(ctx context.Context, localID string, gone []Recipient) (Status, error) {
	_, err := b.set(false, func(w *switches) {
		left := slices.DeleteFunc(slices.Clone(w.shellUsers[localID]), func(r Recipient) bool { return slices.Contains(gone, r) })
		if len(left) == 0 {
			delete(w.shellUsers, localID)
			return
		}
		w.shellUsers[localID] = left
	})
	for _, d := range b.Status().Devices {
		if d.LocalID == localID && d.Lease != nil && !b.mayUseShell(ctx, localID, d.Lease.Lessee) {
			b.shared.update(func() { b.shared.endLocked(func(id string) bool { return id == localID }) })
			b.Rescan()
		}
	}
	return b.Status(), err
}

// mayUseShell tells whether the user confirmed this recipient, which Nexus has verified: by
// itself, or as a member of a team now. Without an answer about the teams it may not.
func (b *Bridge) mayUseShell(ctx context.Context, localID, recipient string) bool {
	w := b.switchesNow()
	if w.shellFort == "" || w.shellFort != b.fortID() || recipient == "" {
		return false
	}
	users := w.shellUsers[localID]
	if slices.Contains(users, Recipient{agentRecipient, recipient}) {
		return true
	}
	if !slices.ContainsFunc(users, func(r Recipient) bool { return r.Kind == teamRecipient }) {
		return false
	}
	status, answer, err := b.nexus.Call(ctx, hive, http.MethodGet, "/v1/directory/teams", nil)
	if err != nil || status != http.StatusOK {
		b.log.Warn("device bridge: the teams can't be read", "status", status, "error", err)
		return false
	}
	teams, err := wire.TeamsOfAgent(answer, recipient)
	if err != nil {
		b.log.Warn("device bridge: the teams can't be read", "error", err)
		return false
	}
	return slices.ContainsFunc(teams, func(id string) bool { return slices.Contains(users, Recipient{teamRecipient, id}) })
}
