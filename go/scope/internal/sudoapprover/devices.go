// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"slices"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

// The devices whose signatures count on this machine, in a root-owned file. Like the config,
// nothing that talks to the service can change the list. An approver does it with
// `workfort-sudo-approver device` and their own sudo, and the service reads it again for
// every answer.

// Device is an entry of the list.
type Device struct {
	KeyID     string `json:"key_id"` // Lowercase hex SHA-256 of the public key.
	Algorithm string `json:"algorithm"`
	PublicKey string `json:"public_key"` // SubjectPublicKeyInfo in DER, Base64.
	// User is the Linux account of this machine that the device answers for.
	User    string    `json:"user"`
	AddedAt time.Time `json:"added_at"`
	AddedBy string    `json:"added_by"`
}

// key are the key's bytes, if the entry is what Add writes.
func (d Device) key() ([]byte, error) {
	key, err := DecodeKey(d.PublicKey)
	if err != nil {
		return nil, err
	}
	if KeyID(key) != d.KeyID || d.Algorithm != algorithm {
		return nil, fmt.Errorf("the entry of device %s is damaged", d.KeyID)
	}
	return key, nil
}

// DecodeKey reads a public key as WorkFort shows it: SPKI in DER, as Base64.
func DecodeKey(text string) ([]byte, error) {
	text = strings.TrimSpace(text)
	key, err := base64.StdEncoding.Strict().DecodeString(text)
	if err != nil || strings.ContainsAny(text, "\r\n") {
		return nil, errors.New("the public key is not valid Base64")
	}
	if _, err := parseKey(key); err != nil {
		return nil, err
	}
	return key, nil
}

// Fingerprint is a key ID in groups of four, to compare by eye.
func Fingerprint(keyID string) string {
	var groups []string
	for group := range slices.Chunk([]rune(keyID), 4) {
		groups = append(groups, string(group))
	}
	return strings.Join(groups, " ")
}

// Devices is the list in a state folder.
type Devices struct {
	stateDir string
	trusted  uint32
}

// NewDevices is the list in stateDir, which only trusted may be able to change.
func NewDevices(stateDir string, trusted uint32) *Devices { return &Devices{stateDir, trusted} }

func (d *Devices) path() string { return join(d.stateDir, "devices.json") }

// List is the list as it is now. No file is an empty list; one that others can change, or
// that can't be read, is an error.
func (d *Devices) List() ([]Device, error) {
	text, err := os.ReadFile(d.path())
	if missing(err) {
		return []Device{}, nil
	}
	if err != nil {
		return nil, at(d.path(), err)
	}
	real, err := canonical(d.path())
	if err != nil {
		return nil, at(d.path(), err)
	}
	if err := onlyChangeableBy(real, d.trusted); err != nil {
		return nil, err
	}
	all := []Device{}
	decoder := json.NewDecoder(bytes.NewReader(text))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&all); err != nil {
		return nil, at(d.path(), err)
	}
	if _, err := decoder.Token(); err != io.EOF {
		return nil, fmt.Errorf("%s: trailing characters", d.path())
	}
	for _, one := range all {
		if one.KeyID == "" || one.User == "" {
			return nil, fmt.Errorf("%s: an entry has no key_id or no user", d.path())
		}
	}
	return all, nil
}

// find is nil without an error when the device isn't on the list.
func (d *Devices) find(keyID string) (*Device, error) {
	all, err := d.List()
	if err != nil {
		return nil, err
	}
	for _, one := range all {
		if one.KeyID == keyID {
			return &one, nil
		}
	}
	return nil, nil
}

// Add adds a device for user, whom the caller has checked.
func (d *Devices) Add(user string, public []byte, by string) (*Device, error) {
	if _, err := parseKey(public); err != nil {
		return nil, err
	}
	device := Device{KeyID(public), algorithm, base64.StdEncoding.EncodeToString(public), user, time.Now().UTC(), by}
	return &device, d.change("device_added", device, by, func(all []Device) ([]Device, error) {
		for _, one := range all {
			if one.KeyID == device.KeyID {
				return nil, fmt.Errorf("this device is on the list already, for %s", one.User)
			}
		}
		return append(all, device), nil
	})
}

// Remove removes a device.
func (d *Devices) Remove(keyID, by string) (*Device, error) {
	device, err := d.find(keyID)
	if err != nil {
		return nil, err
	}
	if device == nil {
		return nil, fmt.Errorf("there is no device %s", keyID)
	}
	return device, d.change("device_removed", *device, by, func(all []Device) ([]Device, error) {
		return slices.DeleteFunc(all, func(one Device) bool { return one.KeyID == keyID }), nil
	})
}

func (d *Devices) change(event string, device Device, by string, f func([]Device) ([]Device, error)) error {
	lock, err := os.OpenFile(join(d.stateDir, "devices.lock"), os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return at(d.stateDir, err)
	}
	defer lock.Close()
	if err := retry(func() error { return unix.Flock(int(lock.Fd()), unix.LOCK_EX) }); err != nil {
		return at(d.stateDir, err)
	}
	all, err := d.List()
	if err != nil {
		return err
	}
	if all, err = f(all); err != nil {
		return err
	}
	b, err := encodePretty(all)
	if err != nil {
		return err
	}
	// Logged first: no change without a trace of it.
	if err := d.log(event, device, by, nil); err != nil {
		return at(d.stateDir, err)
	}
	if err := writeAtomic(d.path(), b, 0o600); err != nil {
		_ = d.log("device_change_failed", device, by, err)
		return at(d.stateDir, err)
	}
	return nil
}

// log writes to devices.log and to the system's log.
func (d *Devices) log(event string, device Device, by string, failed error) error {
	var why any
	if failed != nil {
		why = failed.Error()
	}
	line, err := encode(map[string]any{"at": time.Now().UTC(), "event": event, "key_id": device.KeyID,
		"user": device.User, "by": by, "why": why})
	if err != nil {
		return err
	}
	f, err := os.OpenFile(join(d.stateDir, "devices.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := f.Write(append(line, '\n')); err != nil {
		return err
	}
	if err := f.Sync(); err != nil {
		return err
	}
	// authpriv.notice. A machine without a system log still has the file.
	if s, err := unix.Socket(unix.AF_UNIX, unix.SOCK_DGRAM|unix.SOCK_CLOEXEC|unix.SOCK_NONBLOCK, 0); err == nil {
		defer unix.Close(s)
		_ = unix.Sendto(s, append([]byte("<85>workfort-sudo-approver: audit "), line...), 0, &unix.SockaddrUnix{Name: "/dev/log"})
	}
	return nil
}
