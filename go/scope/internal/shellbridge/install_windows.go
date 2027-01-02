// SPDX-License-Identifier: Apache-2.0

package shellbridge

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

var (
	netUserAdd              = netapi.NewProc("NetUserAdd")
	netUserSetInfo          = netapi.NewProc("NetUserSetInfo")
	netLocalGroupAddMembers = netapi.NewProc("NetLocalGroupAddMembers")

	advapi              = windows.NewLazySystemDLL("advapi32.dll")
	lsaOpenPolicy       = advapi.NewProc("LsaOpenPolicy")
	lsaAddAccountRights = advapi.NewProc("LsaAddAccountRights")
	lsaClose            = advapi.NewProc("LsaClose")
)

// userInfo1 is USER_INFO_1.
type userInfo1 struct {
	name, password *uint16
	passwordAge    uint32
	priv           uint32
	home, comment  *uint16
	flags          uint32
	script         *uint16
}

const (
	usersGroup = "S-1-5-32-545"
	// hiddenUsers are the accounts that the sign-in screen leaves out.
	hiddenUsers = `SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList`
)

// setUser makes the account if it isn't there, and gives it the password, which only the
// service needs.
func setUser(password string) error {
	name, pass := windows.StringToUTF16Ptr(HelperUser), windows.StringToUTF16Ptr(password)
	// USER_PRIV_USER; UF_SCRIPT, UF_PASSWD_CANT_CHANGE and UF_DONT_EXPIRE_PASSWD.
	info := userInfo1{name: name, password: pass, priv: 1, comment: windows.StringToUTF16Ptr("WorkFort runs agents' commands as this account"), flags: 0x1 | 0x40 | 0x10000}
	status, _, _ := netUserAdd.Call(0, 1, uintptr(unsafe.Pointer(&info)), 0)
	if status == 2224 { // NERR_UserExists
		status, _, _ = netUserSetInfo.Call(0, uintptr(unsafe.Pointer(name)), 1003, uintptr(unsafe.Pointer(&pass)), 0)
	}
	if status != 0 {
		return fmt.Errorf("the account %s was not made: error %d", HelperUser, status)
	}
	return nil
}

func addToUsers(account *windows.SID) error {
	sid, err := windows.StringToSid(usersGroup)
	if err != nil {
		return err
	}
	group, _, _, err := sid.LookupAccount("")
	if err != nil {
		return err
	}
	status, _, _ := netLocalGroupAddMembers.Call(0, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(group))), 0, uintptr(unsafe.Pointer(&account)), 1)
	if status != 0 && windows.Errno(status) != windows.ERROR_MEMBER_IN_ALIAS {
		return fmt.Errorf("%s was not added to %s: %w", HelperUser, group, windows.Errno(status))
	}
	return nil
}

// addRights lets the account run as a service, and nobody sign in with it.
func addRights(account *windows.SID) error {
	var attributes windows.OBJECT_ATTRIBUTES
	var policy windows.Handle
	// POLICY_CREATE_ACCOUNT and POLICY_LOOKUP_NAMES.
	if status, _, _ := lsaOpenPolicy.Call(0, uintptr(unsafe.Pointer(&attributes)), 0x10|0x800, uintptr(unsafe.Pointer(&policy))); status != 0 {
		return fmt.Errorf("the security policy can't be opened: %w", windows.NTStatus(status))
	}
	defer lsaClose.Call(uintptr(policy))
	for _, right := range []string{"SeServiceLogonRight", "SeDenyInteractiveLogonRight", "SeDenyRemoteInteractiveLogonRight"} {
		text, err := windows.NewNTUnicodeString(right)
		if err != nil {
			return err
		}
		if status, _, _ := lsaAddAccountRights.Call(uintptr(policy), uintptr(unsafe.Pointer(account)), uintptr(unsafe.Pointer(text)), 1); status != 0 {
			return fmt.Errorf("%s was not given to %s: %w", right, HelperUser, windows.NTStatus(status))
		}
	}
	return nil
}

// InstallHelper sets up the account and the service for the user in --owner. Again, it puts
// this version in place and adds the user.
func InstallHelper(args []string) error {
	if !windows.GetCurrentProcessToken().IsElevated() {
		return errors.New("run this in PowerShell as administrator")
	}
	if len(args) != 2 || args[0] != "--owner" {
		return errors.New("use the command that WorkFort shows")
	}
	owner, err := windows.StringToSid(args[1])
	if err != nil {
		return fmt.Errorf("the owner isn't a user: %w", err)
	}
	if _, _, kind, err := owner.LookupAccount(""); err != nil || kind != windows.SidTypeUser {
		return errors.New("the owner isn't a user of this computer")
	}
	// One that is there has to be sound before anything changes.
	account, err := helperSID()
	if err != nil {
		return err
	}
	if account != nil {
		if err := soundSID(account, owner); err != nil {
			return err
		}
	}
	folder, err := helperFolder()
	if err != nil {
		return err
	}
	config := filepath.Join(folder, "shell-helper.json")
	c, _, err := readHelperConfig(config)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if !slices.Contains(c.Owners, owner.String()) {
		c.Owners = append(c.Owners, owner.String())
	}
	password := rand.Text() + "aA1!" // the end is for a policy that wants all kinds
	if err := setUser(password); err != nil {
		return err
	}
	if account, err = helperSID(); err != nil || account == nil {
		return fmt.Errorf("the account %s is not there: %w", HelperUser, err)
	}
	if err := errors.Join(addToUsers(account), addRights(account), soundSID(account, owner)); err != nil {
		return err
	}
	if k, _, err := registry.CreateKey(registry.LOCAL_MACHINE, hiddenUsers, registry.SET_VALUE); err == nil {
		_ = k.SetDWordValue(HelperUser, 0)
		k.Close()
	}

	m, err := mgr.Connect()
	if err != nil {
		return err
	}
	defer m.Disconnect()
	old, err := m.OpenService(helperService)
	if err == nil {
		defer old.Close()
		if err := stopped(old); err != nil {
			return err
		}
	}
	if err := os.MkdirAll(folder, 0o755); err != nil {
		return err
	}
	program := filepath.Join(folder, "workfort-shell-helper.exe")
	if err := copySelf(program); err != nil {
		return err
	}
	b, err := json.Marshal(c)
	if err != nil {
		return err
	}
	if err := os.WriteFile(config, b, 0o644); err != nil {
		return err
	}
	settings := mgr.Config{StartType: mgr.StartAutomatic, ErrorControl: mgr.ErrorNormal, ServiceStartName: `.\` + HelperUser, Password: password,
		DisplayName: "WorkFort shell helper", Description: "Runs agents' commands as " + HelperUser + "."}
	s := old
	if old == nil {
		if s, err = m.CreateService(helperService, program, settings, "shell-helper", "serve"); err != nil {
			return err
		}
		defer s.Close()
	} else {
		settings.ServiceType = windows.SERVICE_WIN32_OWN_PROCESS
		settings.BinaryPathName = windows.ComposeCommandLine([]string{program, "shell-helper", "serve"})
		if err := s.UpdateConfig(settings); err != nil {
			return err
		}
	}
	_ = s.SetRecoveryActions([]mgr.RecoveryAction{{Type: mgr.ServiceRestart, Delay: 2 * time.Second}}, 60)
	return s.Start()
}

func copySelf(to string) error {
	self, err := os.Executable()
	if err != nil {
		return err
	}
	from, err := os.Open(self)
	if err != nil {
		return err
	}
	defer from.Close()
	f, err := os.Create(to)
	if err != nil {
		return err
	}
	_, err = io.Copy(f, from)
	return errors.Join(err, f.Close())
}

// stopped stops the service and waits for that.
func stopped(s *mgr.Service) error {
	for range 100 {
		now, err := s.Query()
		if err != nil {
			return err
		}
		if now.State == svc.Stopped {
			return nil
		}
		if now.State == svc.Running {
			_, _ = s.Control(svc.Stop)
		}
		time.Sleep(100 * time.Millisecond)
	}
	return errors.New("the service doesn't stop")
}

// UninstallHelper takes the service away. The account stays, as it may have files.
func UninstallHelper() error {
	if !windows.GetCurrentProcessToken().IsElevated() {
		return errors.New("run this in PowerShell as administrator")
	}
	m, err := mgr.Connect()
	if err != nil {
		return err
	}
	defer m.Disconnect()
	if s, err := m.OpenService(helperService); err == nil {
		defer s.Close()
		if err := errors.Join(stopped(s), s.Delete()); err != nil {
			return err
		}
	}
	folder, err := helperFolder()
	if err != nil {
		return err
	}
	for _, name := range []string{"workfort-shell-helper.exe", "shell-helper.json"} {
		if e := os.Remove(filepath.Join(folder, name)); e != nil && !errors.Is(e, fs.ErrNotExist) {
			err = errors.Join(err, e)
		}
	}
	_ = os.Remove(folder) // if it is empty
	return err
}
