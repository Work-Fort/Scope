// SPDX-License-Identifier: Apache-2.0

package shellbridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"unsafe"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
)

const (
	helperPipe    = `\\.\pipe\workfort-shell-helper`
	helperService = "WorkFortShellHelper"
	// pipeAccess is to read and write, and to read who owns the pipe, without the right to
	// make another end of it.
	pipeAccess = windows.FILE_GENERIC_READ | windows.FILE_GENERIC_WRITE&^windows.FILE_APPEND_DATA
)

// strongGroups have rights over the whole computer: Administrators, Power Users, Account,
// Server, Print and Backup Operators, and Hyper-V Administrators.
var strongGroups = []string{"S-1-5-32-544", "S-1-5-32-547", "S-1-5-32-548", "S-1-5-32-549", "S-1-5-32-550", "S-1-5-32-551", "S-1-5-32-578"}

var (
	netapi                = windows.NewLazySystemDLL("netapi32.dll")
	netUserGetLocalGroups = netapi.NewProc("NetUserGetLocalGroups")
)

func currentSID() (*windows.SID, error) {
	u, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return nil, err
	}
	return u.User.Sid, nil
}

// helperSID is the account on this computer. None is not an error.
func helperSID() (*windows.SID, error) {
	computer, err := windows.ComputerName()
	if err != nil {
		return nil, err
	}
	sid, _, kind, err := windows.LookupSID("", computer+`\`+HelperUser)
	switch {
	case errors.Is(err, windows.ERROR_NONE_MAPPED):
		return nil, nil
	case err != nil:
		return nil, err
	case kind != windows.SidTypeUser:
		return nil, errors.New(HelperUser + " is not a user")
	}
	return sid, nil
}

// localGroups are those of a local user, also through other groups.
func localGroups(name string) ([]string, error) {
	user, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return nil, err
	}
	var buf *byte
	var read, total uint32
	status, _, _ := netUserGetLocalGroups.Call(0, uintptr(unsafe.Pointer(user)), 0, 1, // LG_INCLUDE_INDIRECT
		uintptr(unsafe.Pointer(&buf)), 0xffffffff, uintptr(unsafe.Pointer(&read)), uintptr(unsafe.Pointer(&total)))
	if buf != nil {
		defer windows.NetApiBufferFree(buf)
	}
	if status != 0 || read != total {
		return nil, fmt.Errorf("the groups of %s: %w", name, windows.Errno(status))
	}
	if read == 0 {
		return nil, nil
	}
	var out []string
	for _, p := range unsafe.Slice((**uint16)(unsafe.Pointer(buf)), read) {
		out = append(out, windows.UTF16PtrToString(p))
	}
	return out, nil
}

// soundSID is whether the helper's account may run agents' commands for an owner.
func soundSID(account, owner *windows.SID) error {
	if account.Equals(owner) {
		return fmt.Errorf("%w: it is the user's own account", ErrUnsafe)
	}
	for _, kind := range []windows.WELL_KNOWN_SID_TYPE{windows.WinLocalSystemSid, windows.WinLocalServiceSid, windows.WinNetworkServiceSid} {
		if account.IsWellKnown(kind) {
			return fmt.Errorf("%w: it is one of the system's accounts", ErrUnsafe)
		}
	}
	groups, err := localGroups(HelperUser)
	if err != nil {
		return fmt.Errorf("%w: its groups can't be read: %v", ErrUnsafe, err)
	}
	for _, strong := range strongGroups {
		sid, err := windows.StringToSid(strong)
		if err != nil {
			return fmt.Errorf("%w: %v", ErrUnsafe, err)
		}
		// Their names depend on the language. Not every Windows has each of them.
		name, _, _, err := sid.LookupAccount("")
		if errors.Is(err, windows.ERROR_NONE_MAPPED) {
			continue
		}
		if err != nil {
			return fmt.Errorf("%w: %v", ErrUnsafe, err)
		}
		if slices.ContainsFunc(groups, func(g string) bool { return strings.EqualFold(g, name) }) {
			return fmt.Errorf("%w: it is in %s", ErrUnsafe, name)
		}
	}
	return nil
}

// dialHelper connects to the helper if Windows says that the pipe is of HelperUser and that
// account is sound.
func dialHelper(ctx context.Context) (net.Conn, error) {
	self, err := currentSID()
	if err != nil {
		return nil, ErrNotAnswering
	}
	want, err := helperSID()
	if err != nil {
		return nil, ErrNotAnswering
	}
	if want == nil {
		return nil, ErrNotSetUp
	}
	conn, err := winio.DialPipeAccess(ctx, helperPipe, pipeAccess)
	if err != nil {
		return nil, ErrNotAnswering
	}
	if err = ownedBy(conn, want); err == nil {
		err = soundSID(want, self)
	}
	if err != nil {
		conn.Close()
		return nil, err
	}
	return conn, nil
}

func ownedBy(conn net.Conn, want *windows.SID) error {
	pipe, ok := conn.(interface{ Fd() uintptr })
	if !ok {
		return ErrNotAnswering
	}
	sd, err := windows.GetSecurityInfo(windows.Handle(pipe.Fd()), windows.SE_KERNEL_OBJECT, windows.OWNER_SECURITY_INFORMATION)
	if err != nil {
		return ErrNotAnswering
	}
	owner, _, err := sd.Owner()
	if err != nil || owner == nil || !owner.Equals(want) {
		return fmt.Errorf("%w: another account answers", ErrUnsafe)
	}
	return nil
}

// helperConfig is the file that the install writes, where only admins can.
type helperConfig struct {
	// Owners are the SIDs of the accounts whose desktop may use the helper.
	Owners []string `json:"owners"`
}

// helperFolder has the program and its config.
func helperFolder() (string, error) {
	programs, err := windows.KnownFolderPath(windows.FOLDERID_ProgramFiles, 0)
	return filepath.Join(programs, "WorkFort Shell Helper"), err
}

func readHelperConfig(path string) (c helperConfig, owners []*windows.SID, err error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return c, nil, err
	}
	if err := json.Unmarshal(b, &c); err != nil {
		return c, nil, fmt.Errorf("%s: %w", path, err)
	}
	for _, text := range c.Owners {
		sid, err := windows.StringToSid(text)
		if err != nil {
			return c, nil, fmt.Errorf("%s: %w", path, err)
		}
		owners = append(owners, sid)
	}
	if len(owners) == 0 {
		return c, nil, fmt.Errorf("%s names no owner", path)
	}
	return c, owners, nil
}

// pipeSecurity lets only the owners connect, and nobody over the network.
func pipeSecurity(self *windows.SID, owners []*windows.SID) string {
	s := "O:" + self.String() + "D:P(D;;GA;;;NU)(A;;GA;;;" + self.String() + ")"
	for _, o := range owners {
		s += fmt.Sprintf("(A;;0x%x;;;%s)", uint32(pipeAccess), o)
	}
	return s
}

// ServeHelper is the helper: a service that runs as HelperUser.
func ServeHelper() error {
	is, err := svc.IsWindowsService()
	if err != nil {
		return err
	}
	if !is {
		return errors.New("only Windows starts this, as a service")
	}
	return svc.Run(helperService, service{})
}

type service struct{}

func (service) Execute(_ []string, requests <-chan svc.ChangeRequest, status chan<- svc.Status) (bool, uint32) {
	status <- svc.Status{State: svc.StartPending}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	over := make(chan error, 1)
	go func() { over <- serveHelper(ctx) }()
	status <- svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
	for {
		select {
		case err := <-over:
			status <- svc.Status{State: svc.StopPending}
			if err != nil {
				return true, 1
			}
			return false, 0
		case r := <-requests:
			switch r.Cmd {
			case svc.Interrogate:
				status <- r.CurrentStatus
			case svc.Stop, svc.Shutdown:
				status <- svc.Status{State: svc.StopPending}
				cancel()
				<-over
				return false, 0
			}
		}
	}
}

func serveHelper(ctx context.Context) error {
	folder, err := helperFolder()
	if err != nil {
		return err
	}
	_, owners, err := readHelperConfig(filepath.Join(folder, "shell-helper.json"))
	if err != nil {
		return err
	}
	self, err := currentSID()
	if err != nil {
		return err
	}
	s := &helperServer{
		allowed: func(net.Conn) error { return nil }, // Windows has: see pipeSecurity
		sound: func() error {
			if want, err := helperSID(); err != nil || want == nil || !want.Equals(self) {
				return fmt.Errorf("%w: this runs as another one", ErrUnsafe)
			}
			for _, o := range owners {
				if err := soundSID(self, o); err != nil {
					return err
				}
			}
			return nil
		},
		targets: windowsShells,
		runner:  func(target string) Runner { return windowsShell{dialect: target, env: os.Environ} },
	}
	if err := s.sound(); err != nil {
		return err
	}
	// It fails when the pipe is there already, so nobody else can have made it.
	l, err := winio.ListenPipe(helperPipe, &winio.PipeConfig{SecurityDescriptor: pipeSecurity(self, owners)})
	if err != nil {
		return err
	}
	return s.serve(ctx, l)
}

// windowsShells are PowerShell and the WSL distros of this process's account.
func windowsShells(ctx context.Context) ([]string, error) {
	all := []string{PowerShell}
	if _, err := os.Stat(wslProgram()); err != nil {
		return all, nil
	}
	cmd := exec.CommandContext(ctx, wslProgram(), "--list", "--quiet")
	cmd.SysProcAttr = &windows.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW}
	out, err := cmd.Output()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		return all, nil // without a distro, or without WSL, it fails
	}
	for _, name := range wslDistros(out) {
		all = append(all, WSLPrefix+name)
	}
	return all, nil
}

// windowsPlatform is this computer.
type windowsPlatform struct {
	env     func() []string
	install string
}

// NewPlatform is this computer. env is the environment for the user's own commands, and
// program the path of this one, for the install command.
func NewPlatform(env func() []string, program string) Platform {
	owner := ""
	if sid, err := currentSID(); err == nil {
		owner = sid.String()
	}
	return windowsPlatform{env, windowsInstallCommand(program, owner)}
}

func (p windowsPlatform) Shells(ctx context.Context) ([]string, error) { return windowsShells(ctx) }
func (p windowsPlatform) InstallCommand() string                       { return p.install }

// Approval: there is no sudo approver for Windows. One in a WSL distro is checked there, by a
// guarded command.
func (p windowsPlatform) Approval() Approval { return CannotApprove }

func (p windowsPlatform) Runner(dialect string, guarded bool) Runner {
	return windowsShell{dialect, guarded, p.env}
}

func (p windowsPlatform) Helper() Helper { return helperClient{dialHelper} }
