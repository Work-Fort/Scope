// SPDX-License-Identifier: Apache-2.0

//go:build linux || darwin

package shellbridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"os"
	"os/user"
	"path/filepath"
	"slices"
	"strconv"
	"syscall"
)

// Identity answers for the accounts of this computer. Each call asks again.
type Identity interface {
	// Approval is whether the account can approve sudo requests.
	Approval(uid uint32) Approval
	// Privileged is whether it is an admin, or can become one without asking anyone.
	Privileged(uid uint32) (bool, error)
}

// lookupUser is the user ID of an account. None is not an error.
func lookupUser(name string) (uid uint32, found bool, err error) {
	u, err := user.Lookup(name)
	var none user.UnknownUserError
	if errors.As(err, &none) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, err
	}
	n, err := strconv.ParseUint(u.Uid, 10, 32)
	return uint32(n), err == nil, err
}

// unixPeer verifies whom it is connected to. Its fields are others in tests.
type unixPeer struct {
	socket string
	self   uint32
	lookup func(name string) (uid uint32, found bool, err error)
	id     Identity
}

// sound is whether uid may run agents' commands for an owner with the account self: it has
// to be another one, without any right over this computer, and that has to be certain.
func sound(id Identity, uid, self uint32) error {
	if uid == 0 || uid == self {
		return fmt.Errorf("%w: it is root or the user's own account", ErrUnsafe)
	}
	if id.Approval(uid) != CannotApprove {
		return fmt.Errorf("%w: it can approve sudo requests, or that can't be told", ErrUnsafe)
	}
	if yes, err := id.Privileged(uid); err != nil || yes {
		return fmt.Errorf("%w: it is an admin, or that can't be told", ErrUnsafe)
	}
	return nil
}

// dial connects to the helper, if the system says that it runs as HelperUser and that
// account is sound.
func (p unixPeer) dial(ctx context.Context) (net.Conn, error) {
	want, found, err := p.lookup(HelperUser)
	if err != nil {
		return nil, ErrNotAnswering
	}
	if !found {
		return nil, ErrNotSetUp
	}
	conn, err := new(net.Dialer).DialContext(ctx, "unix", p.socket)
	if err != nil {
		return nil, ErrNotAnswering
	}
	uid, err := peerUID(conn.(*net.UnixConn))
	switch {
	case err != nil:
		err = ErrNotAnswering
	case uid != want:
		err = fmt.Errorf("%w: another account answers", ErrUnsafe)
	default:
		err = sound(p.id, uid, p.self)
	}
	if err != nil {
		conn.Close()
		return nil, err
	}
	return conn, nil
}

// helperConfig is the file that the install writes. Only root can change it.
type helperConfig struct {
	// Owners are the accounts whose desktop may use the helper.
	Owners []uint32 `json:"owners"`
}

func rootOnly(path string, trusted uint32) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || !info.Mode().IsRegular() || stat.Uid != trusted || info.Mode().Perm()&0o022 != 0 {
		return fmt.Errorf("%s can be changed by others than root", path)
	}
	return nil
}

func readHelperConfig(path string, trusted uint32) (helperConfig, error) {
	var c helperConfig
	if err := rootOnly(path, trusted); err != nil {
		return c, err
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return c, err
	}
	if err := json.Unmarshal(b, &c); err != nil {
		return c, fmt.Errorf("%s: %w", path, err)
	}
	if len(c.Owners) == 0 || slices.Contains(c.Owners, 0) {
		return c, fmt.Errorf("%s names no owner, or root", path)
	}
	return c, nil
}

// newHelperServer is the helper of the account self.
func newHelperServer(c helperConfig, self uint32, id Identity, runner Runner) *helperServer {
	return &helperServer{
		allowed: func(conn net.Conn) error {
			uid, err := peerUID(conn.(*net.UnixConn))
			if err != nil {
				return err
			}
			if uid == 0 || uid == self || !slices.Contains(c.Owners, uid) {
				return fmt.Errorf("user %d isn't an owner", uid)
			}
			return nil
		},
		sound: func() error {
			for _, owner := range c.Owners {
				if err := sound(id, self, owner); err != nil {
					return err
				}
			}
			return nil
		},
		targets: func(context.Context) ([]string, error) { return []string{Posix}, nil },
		runner:  func(string) Runner { return runner },
	}
}

func listenHelper(path string) (net.Listener, error) {
	// An earlier run left it. The folder is the account's own.
	if err := os.Remove(path); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	l, err := net.Listen("unix", path)
	if err != nil {
		return nil, err
	}
	// Anyone may connect: whom it serves depends on who they are.
	if err := os.Chmod(path, 0o666); err != nil {
		l.Close()
		return nil, err
	}
	return l, nil
}

// ServeHelper is the helper, until ctx ends. The system starts it as HelperUser.
func ServeHelper(ctx context.Context, id Identity) error {
	self := uint32(os.Geteuid())
	if self == 0 || os.Getuid() != int(self) {
		return errors.New("the shell helper never runs as root")
	}
	c, err := readHelperConfig(helperConfigFile, 0)
	if err != nil {
		return err
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	s := newHelperServer(c, self, id, posixShell{home: home, env: os.Environ})
	if err := s.sound(); err != nil {
		return err
	}
	l, err := listenHelper(filepath.Join(helperRunFolder, helperSocket))
	if err != nil {
		return err
	}
	return s.serve(ctx, l)
}

const helperSocket = "helper.sock"

// unixPlatform is this computer.
type unixPlatform struct {
	id      Identity
	env     func() []string
	install string
}

// NewPlatform is this computer. env is the environment for the user's own commands, and
// program the path of this one, for the install command.
func NewPlatform(id Identity, env func() []string, program string) Platform {
	return unixPlatform{id, env, installCommand(program)}
}

// installCommand names the program as the user would, if their shell finds it.
func installCommand(program string) string {
	if program == "/usr/bin/workfort" || program == "/usr/local/bin/workfort" {
		program = "workfort"
	}
	return "sudo " + quote(program) + " shell-helper install"
}

func (p unixPlatform) Shells(context.Context) ([]string, error) { return []string{Posix}, nil }
func (p unixPlatform) InstallCommand() string                   { return p.install }
func (p unixPlatform) Approval() Approval                       { return p.id.Approval(uint32(os.Geteuid())) }

func (p unixPlatform) Runner(string, bool) Runner {
	home, err := os.UserHomeDir()
	if err != nil {
		home = "/"
	}
	return posixShell{home: home, env: p.env}
}

func (p unixPlatform) Helper() Helper {
	return helperClient{unixPeer{filepath.Join(helperRunFolder, helperSocket), uint32(os.Geteuid()), lookupUser, p.id}.dial}
}
