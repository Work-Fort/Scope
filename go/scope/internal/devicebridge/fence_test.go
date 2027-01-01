// SPDX-License-Identifier: Apache-2.0

package devicebridge

import (
	"encoding/json"
	"maps"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// The sequences are Work-Fort/Proto's own, which Nexus is held to as well.
func TestLeaseFenceContract(t *testing.T) {
	raw, err := os.ReadFile("testdata/lease_fence.json")
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		Kinds   []string `json:"kinds_before_binding"`
		Streams []struct {
			ID    string `json:"id"`
			Steps []struct {
				Frame  json.RawMessage `json:"frame"`
				Accept bool            `json:"accept"`
				Open   []uint32        `json:"open"`
			} `json:"steps"`
		} `json:"streams"`
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Streams) == 0 || !slices.Equal(v.Kinds, []string{adbKind}) {
		t.Fatalf("%d sequences, old kinds %v", len(v.Streams), v.Kinds)
	}
	for _, sequence := range v.Streams {
		t.Run(sequence.ID, func(t *testing.T) {
			f, open := newFence(), map[uint32]string{}
			for i, step := range sequence.Steps {
				frame, err := wire.ReadDeviceFrame(step.Frame)
				if err != nil {
					t.Fatal(err)
				}
				var ended []string
				switch frame.Type {
				case "register":
					var r struct{ Devices []LocalDevice }
					if err := json.Unmarshal(step.Frame, &r); err != nil {
						t.Fatal(err)
					}
					for i := range r.Devices {
						r.Devices[i].LocalID = r.Devices[i].Kind + ":" + r.Devices[i].Serial
					}
					ended = f.offer(r.Devices)
				case "registered":
					ended = f.registered(frame.Devices)
				case "lease_updated":
					ended = f.leaseUpdated(frame.DeviceID, frame.Generation, frame.Lease)
				case "stream_open":
					got := f.admits(frame)
					if got != step.Accept {
						t.Errorf("step %d: accept %v, want %v", i, got, step.Accept)
					}
					if got {
						open[frame.StreamID] = frame.DeviceID
					}
					continue
				default:
					t.Fatalf("step %d: type %q", i, frame.Type)
				}
				maps.DeleteFunc(open, func(_ uint32, device string) bool { return slices.Contains(ended, device) })
				if got := slices.Sorted(maps.Keys(open)); !slices.Equal(got, step.Open) {
					t.Errorf("step %d: open streams %v, want %v", i, got, step.Open)
				}
			}
		})
	}
}

func serialPort(serial string) LocalDevice {
	return LocalDevice{LocalID: SerialLocalID(serial), Kind: SerialKind, Serial: serial, Label: "CP2102 (ttyUSB0)"}
}

func browser(serial string) LocalDevice {
	return LocalDevice{LocalID: BrowserLocalID(serial), Kind: BrowserKind, Serial: serial, Label: "Chrome", SessionOnly: true}
}

func TestTheSameSerialOfAnotherKindIsAnotherDevice(t *testing.T) {
	phone, port := pixel("X1"), serialPort("X1")
	for _, order := range [][]LocalDevice{{phone, port}, {port, phone}} {
		f := newFence()
		f.offer(order)
		f.registered([]wire.RegisteredDevice{{ID: "rdev_phone", Kind: adbKind, Serial: "X1"}})
		if got := f.devices["rdev_phone"]; got != phone || len(f.devices) != 1 {
			t.Fatalf("%+v", f.devices)
		}
	}
	f := newFence()
	f.offer([]LocalDevice{port})
	for _, r := range []wire.RegisteredDevice{
		{ID: "r", Kind: adbKind, Serial: "X1"},
		{ID: "r", Serial: "X1"}, // the serial alone is not enough
		{ID: "r", LocalID: port.LocalID},
		{ID: "r", LocalID: port.LocalID, Kind: SerialKind},
		{ID: "r", LocalID: phone.LocalID, Kind: SerialKind, Serial: "X1"},
	} {
		if f.registered([]wire.RegisteredDevice{r}); len(f.devices) != 0 {
			t.Errorf("%+v took the serial port", r)
		}
	}
}

// Over the real tunnel: the leases of the other kinds open nothing on the device with
// the same serial, and it needs a full binding.
func TestStreamsOfAKind(t *testing.T) {
	t.Run(SerialKind, func(t *testing.T) { testStreamsOfAKind(t, SerialKind, BrowserKind) })
	t.Run(BrowserKind, func(t *testing.T) { testStreamsOfAKind(t, BrowserKind, SerialKind) })
}

func testStreamsOfAKind(t *testing.T, kind, other string) {
	phones := newFake(pixel("X1"))
	fakes := map[string]*fakeTransport{SerialKind: newFake(serialPort("X1")), BrowserKind: newFake(browser("X1"))}
	ports := fakes[kind]
	f := setUp(t, phones, func(b *Bridge) {
		b.transport = newExclusive(withKind{withKind{phones, serialPrefix, fakes[SerialKind]}, browserPrefix, fakes[BrowserKind]})
		b.shared.switches.enabled["serial:X1"], b.shared.switches.enabled["browser:X1"] = true, true
	})
	f.connect(registerDevice{LocalDevice: browser("X1")}, registerDevice{LocalDevice: serialPort("X1")}, registerDevice{LocalDevice: pixel("X1")})
	f.send(`{"type":"registered","devices":[{"id":"rdev_p","kind":"adb","serial":"X1"},{"id":"rdev_s","kind":"` + kind + `","serial":"X1"},
		{"id":"rdev_o","kind":"` + other + `","serial":"X1"}]}`)
	lease := func(device, id, generation string) string {
		return `{"type":"lease_updated","device_id":"` + device + `","lease_generation":"` + generation +
			`","lease":{"lease_id":"` + id + `","device_id":"` + device + `","lessee":"scope-dev","lent_by":"owner","until_revoked":true}}`
	}
	refused := func(open string) {
		t.Helper()
		f.send(open)
		f.want(`{"type":"stream_close","stream_id":1,"reason":"stale_binding"}`)
	}
	bound := `{"type":"stream_open","stream_id":1,"device_id":"rdev_s","lease_id":"l1","lease_generation":"7","kind":"` + kind + `","recipient":"scope-dev"}`
	f.send(lease("rdev_p", "l1", "7"))
	refused(bound)
	f.send(lease("rdev_o", "l1", "7"))
	refused(bound)
	f.send(lease("rdev_s", "l1", "7"))
	refused(`{"type":"stream_open","stream_id":1,"device_id":"rdev_s"}`)
	refused(strings.Replace(bound, `"`+kind+`"`, `"adb"`, 1))
	refused(strings.Replace(bound, `"`+kind+`"`, `"`+other+`"`, 1))
	refused(strings.Replace(bound, `"7"`, `"6"`, 1))
	refused(strings.Replace(bound, "scope-dev", "owner", 1))
	if len(phones.phones)+len(ports.phones)+len(fakes[other].phones) != 0 {
		t.Fatal("a refused stream opened a device")
	}
	f.send(bound)
	f.want(`{"type":"stream_ready","stream_id":1}`)
	port := receive(t, ports.phones, "open")

	// The next lease ends the stream of this one.
	f.send(lease("rdev_s", "l2", "8"))
	receive(t, port.closed, "close")
	f.want(`{"type":"stream_close","stream_id":1,"reason":"eof"}`)
	refused(bound)
	devices := f.bridge.Status().Devices
	row := devices[slices.IndexFunc(devices, func(d DeviceStatus) bool { return d.Kind == kind })]
	if row.Lease == nil || row.Lease.LeaseID != "l2" || !row.Lease.UntilRevoked {
		t.Errorf("%+v", row)
	}
	// Containers on this computer connect without saying to what.
	if err := f.bridge.LendLocally(row.LocalID, Duration{UntilRevoked: true}); err == nil {
		t.Error("lent it to the adb listener")
	}
}

func TestSerialPortTexts(t *testing.T) {
	id := SerialLocalID("X1")
	for got, want := range map[string]string{
		openErrorText(id, HeldBy(Holder{"screen", 812})): "screen (PID 812) is using this serial port. Close it to share the serial port.",
		openErrorText(id, HeldBy(Holder{})):              "Another program is using this serial port. Close it to share the serial port.",
		openErrorText(id, os.ErrPermission):              "Can't open the serial port: permission denied",
		linkErrorText(id, "gone"):                        "Lost the connection to the serial port: gone",
		openErrorText(BrowserLocalID("X1"), ErrHeld):     "Another program is using this browser. Close it to share the browser.",
	} {
		if got != want {
			t.Errorf("got %q, want %q", got, want)
		}
	}
}
