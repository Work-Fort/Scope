// SPDX-License-Identifier: Apache-2.0

package stack

import (
	"encoding/binary"
	"errors"
	"syscall"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	advapi32    = windows.NewLazySystemDLL("advapi32.dll")
	credReadW   = advapi32.NewProc("CredReadW")
	credWriteW  = advapi32.NewProc("CredWriteW")
	credDeleteW = advapi32.NewProc("CredDeleteW")
	credFree    = advapi32.NewProc("CredFree")
)

const (
	credTypeGeneric       = 1
	credPersistEnterprise = 3
	credMaxBlob           = 5 * 512
)

// credential is CREDENTIALW.
type credential struct {
	Flags          uint32
	Type           uint32
	TargetName     *uint16
	Comment        *uint16
	LastWritten    windows.Filetime
	BlobSize       uint32
	Blob           *byte
	Persist        uint32
	AttributeCount uint32
	Attributes     uintptr
	TargetAlias    *uint16
	UserName       *uint16
}

func credTarget(key string) (*uint16, error) {
	return windows.UTF16PtrFromString(key + "." + KeychainService)
}

func keychainGet(key string) (string, bool, error) {
	target, err := credTarget(key)
	if err != nil {
		return "", false, err
	}
	var c *credential
	ok, _, err := credReadW.Call(uintptr(unsafe.Pointer(target)), credTypeGeneric, 0, uintptr(unsafe.Pointer(&c)))
	if ok == 0 {
		if errors.Is(err, windows.ERROR_NOT_FOUND) {
			return "", false, nil
		}
		return "", false, err
	}
	defer credFree.Call(uintptr(unsafe.Pointer(c)))
	if c.BlobSize%2 != 0 {
		return "", false, errors.New("the stored value is not text")
	}
	blob := unsafe.Slice(c.Blob, c.BlobSize)
	units := make([]uint16, c.BlobSize/2)
	for i := range units {
		units[i] = binary.LittleEndian.Uint16(blob[2*i:])
	}
	clear(blob)
	return string(utf16.Decode(units)), true, nil
}

func keychainSet(key, value string) error {
	target, err := credTarget(key)
	if err != nil {
		return err
	}
	user, err := windows.UTF16PtrFromString(key)
	if err != nil {
		return err
	}
	var blob []byte
	for _, u := range utf16.Encode([]rune(value)) {
		blob = binary.LittleEndian.AppendUint16(blob, u)
	}
	if len(blob) > credMaxBlob {
		return errors.New("the value is too long for the Windows Credential Manager")
	}
	c := credential{
		Type: credTypeGeneric, TargetName: target, Persist: credPersistEnterprise, UserName: user,
		BlobSize: uint32(len(blob)),
	}
	if len(blob) > 0 {
		c.Blob = &blob[0]
	}
	if ok, _, err := credWriteW.Call(uintptr(unsafe.Pointer(&c)), 0); ok == 0 {
		return err
	}
	clear(blob)
	return nil
}

func keychainDelete(key string) error {
	target, err := credTarget(key)
	if err != nil {
		return err
	}
	ok, _, err := credDeleteW.Call(uintptr(unsafe.Pointer(target)), credTypeGeneric, 0)
	if ok == 0 && !errors.Is(err, syscall.Errno(windows.ERROR_NOT_FOUND)) {
		return err
	}
	return nil
}
