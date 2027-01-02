// SPDX-License-Identifier: Apache-2.0

package shellbridge

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/shellv1"
)

// Account is whom commands run as. Only the user chooses it, for all shells of the computer.
type Account string

const (
	// Separate is HelperUser, through the helper.
	Separate Account = "separate"
	// OwnUnlessApprover is the user's own account, while that can't approve sudo requests.
	OwnUnlessApprover Account = "own_unless_approver"
	// Own is the user's own account, always. Nothing but the user chooses it.
	Own Account = "own"
)

// Approval is whether an account can approve sudo requests on this computer, at the
// computer or by signing for another one.
type Approval int

const (
	// ApprovalUnknown counts as one that can.
	ApprovalUnknown Approval = iota
	CannotApprove
	CanApprove
)

// Platform is what differs between systems.
type Platform interface {
	// Shells are the dialects of the shells that the user's own account has.
	Shells(ctx context.Context) ([]string, error)
	// Runner runs commands as the user's own account. guarded: not where that account
	// can approve sudo requests, as far as only the shell itself can tell.
	Runner(dialect string, guarded bool) Runner
	// Approval is that of the user's own account now.
	Approval() Approval
	Helper() Helper
	// InstallCommand is what an admin runs to set up the helper.
	InstallCommand() string
}

// Helper states.
const (
	HelperReady        = "ready"
	HelperNotSetUp     = "not_set_up"
	HelperNotAnswering = "not_answering"
	HelperUnsafe       = "unsafe"
)

// State is what the user can choose from.
type State struct {
	Helper   string
	Approval Approval
	// helperShells are the dialects that the helper has.
	helperShells []string
}

// Allows tells whether commands may run as a now.
func (s State) Allows(a Account) bool {
	switch a {
	case Separate:
		return s.Helper == HelperReady
	case OwnUnlessApprover:
		return s.Approval == CannotApprove
	case Own:
		return true
	}
	return false
}

// Default is the safe account for a user who chose none, or "": then they have to.
func (s State) Default() Account {
	for _, a := range []Account{Separate, OwnUnlessApprover} {
		if s.Allows(a) {
			return a
		}
	}
	return ""
}

// Problem is why a shell can't be used.
type Problem string

const (
	// NotAvailable: the account doesn't work.
	NotAvailable Problem = "not_available"
	// NotWithAccount: only the user's own account has this shell.
	NotWithAccount Problem = "not_with_account"
	// NoStart: it didn't start the last time. It may be tried again.
	NoStart Problem = "no_start"
)

// Shell is one shell of this computer.
type Shell struct {
	Dialect string
	// Serial tells it from the shells of the user's other computers.
	Serial  string
	Label   string
	Problem Problem
}

// Manager has the shells and the sessions in them.
type Manager struct {
	platform   Platform
	generation func() (uint64, error)
	log        *slog.Logger
	idFile     string

	mu       sync.Mutex
	account  Account
	state    State
	sessions map[*Session]chan struct{} // closed once it is over
	failed   map[string]bool            // by dialect: the shell didn't start
	listed   []string
	at       time.Time // of listed and state, by look
	looking  bool
	id       string
}

// relook is how often List looks for shells and at the state: that starts a program on
// Windows, and asks the helper.
const relook = 5 * time.Second

// lookTime is for a WSL that has to start first.
const lookTime = 20 * time.Second

// NewManager has no account yet, so nothing runs. Each generation must be greater than all
// before it. config is the folder for the computer's ID.
func NewManager(p Platform, config string, generation func() (uint64, error), log *slog.Logger) *Manager {
	return &Manager{platform: p, generation: generation, log: log, idFile: filepath.Join(config, "shell-computer-id"),
		sessions: map[*Session]chan struct{}{}, failed: map[string]bool{}}
}

// InstallCommand is what an admin runs to set up the separate account.
func (m *Manager) InstallCommand() string { return m.platform.InstallCommand() }

// Refresh looks at what the user can choose from now.
func (m *Manager) Refresh(ctx context.Context) State {
	s := State{Approval: m.platform.Approval(), Helper: HelperReady}
	var err error
	s.helperShells, err = m.platform.Helper().Probe(ctx)
	switch {
	case err == nil:
	case errors.Is(err, ErrNotSetUp):
		s.Helper = HelperNotSetUp
	case errors.Is(err, ErrUnsafe):
		s.Helper = HelperUnsafe
	default:
		s.Helper = HelperNotAnswering
	}
	m.mu.Lock()
	m.state = s
	m.mu.Unlock()
	return s
}

// State is what Refresh found last.
func (m *Manager) State() State {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.state
}

// look finds the shells and the state.
func (m *Manager) look(ctx context.Context) error {
	dialects, err := m.platform.Shells(ctx)
	m.Refresh(ctx)
	m.mu.Lock()
	defer m.mu.Unlock()
	if err == nil {
		m.listed = dialects
	}
	m.at = time.Now()
	return err
}

// SetAccount ends every session of another account and returns once their jobs have ended.
func (m *Manager) SetAccount(a Account) {
	m.mu.Lock()
	if m.account == a {
		m.mu.Unlock()
		return
	}
	m.account = a
	var ends []chan struct{}
	for s, end := range m.sessions {
		s.End(shellv1.CodeTargetClosed)
		ends = append(ends, end)
	}
	m.mu.Unlock()
	for _, end := range ends {
		<-end
	}
}

// computerID is made once.
func (m *Manager) computerID() (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.id != "" {
		return m.id, nil
	}
	if b, err := os.ReadFile(m.idFile); err == nil {
		if id := strings.TrimSpace(string(b)); len(id) == len(rand.Text()) {
			m.id = id
			return id, nil
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	id := rand.Text()
	if err := os.MkdirAll(filepath.Dir(m.idFile), 0o700); err != nil {
		return "", err
	}
	if err := os.WriteFile(m.idFile, []byte(id+"\n"), 0o600); err != nil {
		return "", err
	}
	m.id = id
	return id, nil
}

// Label is what the user calls a shell.
func Label(dialect string) string {
	distro, wsl := strings.CutPrefix(dialect, WSLPrefix)
	switch {
	case dialect == PowerShell:
		return "PowerShell"
	case !wsl:
		return "This computer"
	}
	for name, label := range map[string]string{"archlinux": "Arch Linux", "kali-linux": "Kali Linux"} {
		if strings.EqualFold(distro, name) {
			return label
		}
	}
	for _, name := range []string{"Ubuntu", "openSUSE", "FedoraLinux", "OracleLinux", "AlmaLinux", "SUSE"} {
		if rest, ok := strings.CutPrefix(distro, name+"-"); ok {
			return name + " " + strings.ReplaceAll(rest, "-", " ")
		}
	}
	return distro
}

// List is every shell of the user's own account, with what keeps it from being used. Only
// the first one waits: later ones have what was found last, and look again at times.
func (m *Manager) List(ctx context.Context) ([]Shell, error) {
	id, err := m.computerID()
	if err != nil {
		return nil, err
	}
	m.mu.Lock()
	first, again := m.at.IsZero(), !m.looking && time.Since(m.at) >= relook
	if !first && again {
		m.looking = true
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), lookTime)
			defer cancel()
			if err := m.look(ctx); err != nil {
				m.log.Warn("the shells can't be listed", "error", err)
			}
			m.mu.Lock()
			m.looking = false
			m.mu.Unlock()
		}()
	}
	m.mu.Unlock()
	if first {
		if err := m.look(ctx); err != nil {
			return nil, err
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	dialects := m.listed
	out := make([]Shell, 0, len(dialects))
	for _, d := range dialects {
		s := Shell{Dialect: d, Serial: id + ":" + d, Label: Label(d)}
		switch {
		case !m.state.Allows(m.account):
			s.Problem = NotAvailable
		case m.account == Separate && !slices.Contains(m.state.helperShells, d):
			s.Problem = NotWithAccount
		case m.failed[d]:
			s.Problem = NoStart
		}
		out = append(out, s)
	}
	return out, nil
}

// Serve is one session of an agent in a shell. recipient is for the log, which gets neither
// commands nor output.
func (m *Manager) Serve(ctx context.Context, conn io.ReadWriteCloser, dialect, recipient string) error {
	generation, err := m.generation()
	if err != nil {
		conn.Close()
		return fmt.Errorf("no session: %w", err)
	}
	end := make(chan struct{})
	defer close(end)
	m.mu.Lock()
	s := NewSession(conn, generation, dialect, &accountRunner{m, m.account, dialect})
	m.sessions[s] = end
	m.mu.Unlock()
	began := time.Now()
	m.log.Info("shell session started", "recipient", recipient, "shell", dialect, "generation", generation)
	err = s.Serve(ctx)
	m.mu.Lock()
	delete(m.sessions, s)
	m.mu.Unlock()
	reason := "disconnected"
	if e := (*Error)(nil); errors.As(err, &e) {
		reason = e.Code.String()
	}
	m.log.Info("shell session ended", "recipient", recipient, "shell", dialect, "generation", generation,
		"duration", time.Since(began).Round(time.Millisecond), "reason", reason)
	return err
}

// accountRunner runs commands as the account of its session, and as no other. It checks
// right before each command that this is still allowed.
type accountRunner struct {
	m       *Manager
	account Account
	dialect string
}

func (r *accountRunner) Run(ctx context.Context, c Command, started func(), output Output) (Result, error) {
	r.m.mu.Lock()
	now := r.m.account
	r.m.mu.Unlock()
	if now != r.account {
		return Result{}, refuse(shellv1.CodeTargetClosed, "the shell isn't shared in the same way any more")
	}
	var runner Runner
	switch {
	case r.account == Separate:
		runner = r.m.platform.Helper().Runner(r.dialect) // it checks by itself
	case r.account == Own:
		runner = r.m.platform.Runner(r.dialect, false)
	case r.account == OwnUnlessApprover && r.m.platform.Approval() == CannotApprove:
		runner = r.m.platform.Runner(r.dialect, true)
	default:
		return Result{}, refuse(shellv1.CodeIsolationDenied, "the command can't be isolated as the user chose")
	}
	result, err := runner.Run(ctx, c, func() { r.failed(false); started() }, output)
	if e := (*Error)(nil); errors.As(err, &e) && e.noShell {
		r.failed(true)
	}
	return result, err
}

func (r *accountRunner) failed(is bool) {
	r.m.mu.Lock()
	defer r.m.mu.Unlock()
	if is {
		r.m.failed[r.dialect] = true
	} else {
		delete(r.m.failed, r.dialect)
	}
}
