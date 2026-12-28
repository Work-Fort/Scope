// SPDX-License-Identifier: Apache-2.0

package device

import (
	"os"
	"path/filepath"
	"slices"
	"testing"

	"golang.org/x/sys/unix"

	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
)

func TestFindsOnlyFIDOInterfaces(t *testing.T) {
	class := t.TempDir()
	for name, descriptor := range map[string][]byte{"hidraw0": {0x05, 0x01, 0x09, 0x06}, "hidraw1": {0x06, 0xd0, 0xf1, 0x09, 0x01}} {
		dir := filepath.Join(class, name, "device")
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "report_descriptor"), descriptor, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if got := fidoDevices(class); !slices.Equal(got, []string{"/dev/hidraw1"}) {
		t.Errorf("%q", got)
	}
	if got := fidoDevices("/nonexistent"); len(got) != 0 {
		t.Errorf("%q", got)
	}
}

// TestReportsOverHidraw uses a socket in place of the device: both keep messages apart.
func TestReportsOverHidraw(t *testing.T) {
	ends, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_SEQPACKET|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	h := &hidraw{ends[0]}
	defer h.Close()
	sent := hardwarekey.Report{1, 2, 3}
	if err := h.Write(&sent); err != nil {
		t.Fatal(err)
	}
	got := make([]byte, 100)
	n, err := unix.Read(ends[1], got)
	if err != nil || n != 65 || got[0] != 0 || !slices.Equal(got[1:65], sent[:]) {
		t.Fatalf("% x, %v", got[:n], err)
	}
	var report hardwarekey.Report
	if ok, err := h.Read(&report); ok || err != nil {
		t.Fatalf("a report from nowhere: %v, %v", ok, err)
	}
	unix.Write(ends[1], sent[:])
	if ok, err := h.Read(&report); !ok || err != nil || report != sent {
		t.Fatalf("%v, %v, % x", ok, err, report)
	}
	unix.Close(ends[1])
	if _, err := h.Read(&report); err != hardwarekey.ErrRemoved {
		t.Errorf("unplugged: %v", err)
	}
	if err := h.Write(&sent); err != hardwarekey.ErrRemoved {
		t.Errorf("unplugged: %v", err)
	}
}
