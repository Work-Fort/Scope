// SPDX-License-Identifier: Apache-2.0

//go:build linux

package deviced

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"time"

	"golang.org/x/sys/unix"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/sentinelv1"
)

// phase is how far an enrollment is.
type phase string

const (
	// pending: the Fort may have been told that the person agreed, and its answer isn't here.
	pending  phase = "pending"
	enrolled phase = "enrolled"
	// released: by the Fort, which may not know yet that it is done here.
	released phase = "released"
)

// enrollment is what the service keeps about the Fort. The key has a file of its own.
type enrollment struct {
	Phase       phase     `json:"phase"`
	FortID      string    `json:"fort_id"`
	FortName    string    `json:"fort_name"`
	DeviceID    string    `json:"device_id"`
	Generation  int64     `json:"enrollment_generation"`
	Thumbprint  string    `json:"device_key_thumbprint"`
	Endpoint    string    `json:"sentinel_endpoint"`
	Claim       string    `json:"claim_id,omitempty"`
	Challenge   []byte    `json:"challenge,omitempty"`
	ClaimEnds   time.Time `json:"claim_expires_at,omitzero"`
	Credential  string    `json:"credential,omitempty"`
	RenewBefore time.Time `json:"renew_before,omitzero"`
}

func (e *enrollment) binding() *sentinelv1.EnrollmentBinding {
	return &sentinelv1.EnrollmentBinding{FortId: e.FortID, DeviceId: e.DeviceID, EnrollmentGeneration: e.Generation,
		DeviceKeyThumbprint: e.Thumbprint, Scope: sentinelv1.ScopeFullMachine}
}

// take keeps a credential, if it is for this enrollment.
func (e *enrollment) take(c *sentinelv1.DeviceCredential) error {
	if c.GetCredential() == "" || c.RenewBefore == nil || !sentinelv1.Equal(c.Binding, e.binding()) {
		return errors.New("the credential isn't for this enrollment")
	}
	e.Credential, e.RenewBefore = c.Credential, c.RenewBefore.AsTime()
	return nil
}

// store is the service's folder. Everybody may read the status in it, and only root what
// is in private.
type store struct{ dir string }

const (
	enrollmentFile = "enrollment.json"
	keyFile        = "device.key"
	operationsFile = "operations.json"
	checkFile      = "updates.json"
	outputDir      = "output"
)

var errBusy = errors.New("workfort-device is already at work")

func (s store) private(name string) string { return filepath.Join(s.dir, "private", name) }

func (s store) create() error {
	if err := os.MkdirAll(s.dir, 0o755); err != nil {
		return err
	}
	if err := os.MkdirAll(s.private(outputDir), 0o700); err != nil {
		return err
	}
	return os.Chmod(s.private(""), 0o700)
}

// lock keeps every other process of the service out, until unlock.
func (s store) lock() (unlock func(), err error) {
	if err := s.create(); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(s.private("lock"), os.O_CREATE|os.O_RDWR|unix.O_CLOEXEC, 0o600)
	if err != nil {
		return nil, err
	}
	if err := unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		f.Close()
		if errors.Is(err, unix.EWOULDBLOCK) {
			return nil, errBusy
		}
		return nil, err
	}
	return func() { f.Close() }, nil
}

// write replaces a file as a whole, and is on the disk when it returns.
func write(path string, content []byte, mode fs.FileMode) error {
	f, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+"-") // 0600
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.Write(content)
	if err == nil {
		err = f.Chmod(mode)
	}
	if err == nil {
		err = f.Sync()
	}
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	if err := os.Rename(f.Name(), path); err != nil {
		return err
	}
	return syncDir(filepath.Dir(path))
}

func syncDir(path string) error {
	dir, err := os.Open(path)
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

func remove(path string) error {
	if err := os.Remove(path); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return err
	}
	return syncDir(filepath.Dir(path))
}

func (s store) save(name string, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return write(s.private(name), b, 0o600)
}

// load reads a file into v. It may not exist.
func (s store) load(name string, v any) (found bool, err error) {
	b, err := os.ReadFile(s.private(name))
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err == nil {
		err = json.Unmarshal(b, v)
	}
	if err != nil {
		return false, fmt.Errorf("%s: %w", name, err)
	}
	return true, nil
}

// enrollment is nil when the computer isn't enrolled.
func (s store) enrollment() (*enrollment, deviceKey, error) {
	var e enrollment
	found, err := s.load(enrollmentFile, &e)
	if err != nil || !found {
		return nil, nil, err
	}
	sealed, err := os.ReadFile(s.private(keyFile))
	if err != nil {
		return nil, nil, err
	}
	key, err := openKey(sealed)
	if err != nil {
		return nil, nil, err
	}
	if thumbprint(key) != e.Thumbprint {
		return nil, nil, errors.New("the device key isn't that of the enrollment")
	}
	return &e, key, nil
}

// begin keeps a new enrollment. The key is there before what needs it.
func (s store) begin(e *enrollment, k deviceKey) error {
	sealed, err := k.Seal()
	if err != nil {
		return err
	}
	if err := write(s.private(keyFile), sealed, 0o600); err != nil {
		return err
	}
	return s.save(enrollmentFile, e)
}

// wipe removes what the Fort had here, but the key and whose it is: see end.
func (s store) wipe() error {
	return errors.Join(remove(s.private(operationsFile)), remove(s.private(checkFile)), os.RemoveAll(s.private(outputDir)), os.RemoveAll(filepath.Join(s.dir, "pacman")),
		remove(filepath.Join(s.dir, statusName)))
}

// end removes the rest: the computer is as it was before.
func (s store) end() error {
	if err := s.wipe(); err != nil {
		return err
	}
	return errors.Join(remove(s.private(enrollmentFile)), remove(s.private(keyFile)))
}

const statusName = "status.json"

// publish shows the status to everybody.
func (s store) publish(st *sentinelv1.LocalDeviceStatus) error {
	b, err := sentinelv1.Encode(st)
	if err != nil {
		return err
	}
	return write(filepath.Join(s.dir, statusName), append(b, '\n'), 0o644)
}
