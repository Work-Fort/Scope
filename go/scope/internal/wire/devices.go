// SPDX-License-Identifier: Apache-2.0

package wire

import (
	"encoding/json"

	nexusv1 "github.com/Work-Fort/Proto/gen/go/workfort/nexus/v1"
	protowire "github.com/Work-Fort/Proto/wire"
)

// The device bridge's side of Nexus: the control frames of its tunnel, and the
// requests that lend a device.

// Device is an attached device as Nexus gets to know it.
type Device struct {
	LocalID, Kind, Serial, Label string
	Busy                         bool
	// SessionOnly: Serial is made up for one share, so the fort keeps nothing under it.
	SessionOnly bool
}

// RegisterDevices is the full list of attached devices.
func RegisterDevices(devices []Device) ([]byte, error) {
	f := &nexusv1.RegisterRemoteDevicesFrame{Type: "register"}
	for _, d := range devices {
		f.Devices = append(f.Devices, &nexusv1.RemoteDeviceRegistration{
			Kind: d.Kind, Serial: d.Serial, Label: d.Label, LocalId: d.LocalID, Busy: d.Busy, SessionOnly: d.SessionOnly,
		})
	}
	return protowire.Marshal(f)
}

// StreamReady says that a stream can carry data.
func StreamReady(id uint32) ([]byte, error) {
	return protowire.Marshal(&nexusv1.RemoteDeviceStreamReadyFrame{Type: "stream_ready", StreamId: id})
}

// StreamClose refuses or ends a stream.
func StreamClose(id uint32, reason string) ([]byte, error) {
	return protowire.Marshal(&nexusv1.RemoteDeviceStreamCloseFrame{Type: "stream_close", StreamId: id, Reason: reason})
}

// RegisteredDevice is a device that Nexus accepted.
type RegisteredDevice struct{ ID, LocalID, Kind, Serial string }

// DeviceLease is Nexus's lease on a device.
type DeviceLease struct {
	LeaseID, DeviceID, Lessee, VMID, JobID, LeasedAt, ExpiresAt, LentBy string
	UntilRevoked                                                        bool
}

// DeviceFrame is any control frame from Nexus; Type says which fields count.
type DeviceFrame struct {
	Type string
	// Devices is of "registered".
	Devices []RegisteredDevice
	// DeviceID and Generation are of "lease_updated" and "stream_open".
	DeviceID   string
	Generation uint64
	// Lease is of "lease_updated"; nil once the lease has ended.
	Lease *DeviceLease
	// StreamID is of "stream_open" and "stream_close"; the next three of "stream_open".
	StreamID                 uint32
	LeaseID, Kind, Recipient string
	// Reason is of "stream_close"; Code and Message are of "error".
	Reason, Code, Message string
}

// ReadDeviceFrame gives a frame of an unknown type its Type only.
func ReadDeviceFrame(b []byte) (DeviceFrame, error) {
	var f DeviceFrame
	var head struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(b, &head); err != nil {
		return f, err
	}
	f.Type = head.Type
	switch f.Type {
	case "registered":
		m, err := read[nexusv1.RemoteDevicesRegisteredFrame](b)
		if err != nil {
			return f, err
		}
		for _, d := range m.GetDevices() {
			f.Devices = append(f.Devices, RegisteredDevice{d.GetId(), d.GetLocalId(), d.GetKind(), d.GetSerial()})
		}
	case "lease_updated":
		m, err := read[nexusv1.RemoteDeviceLeaseUpdatedFrame](b)
		if err != nil {
			return f, err
		}
		f.DeviceID, f.Generation = m.GetDeviceId(), m.GetLeaseGeneration()
		if l := m.GetLease(); l != nil {
			f.Lease = &DeviceLease{
				LeaseID: l.GetLeaseId(), DeviceID: l.GetDeviceId(), Lessee: l.GetLessee(), VMID: l.GetVmId(), JobID: l.GetJobId(),
				LeasedAt: l.GetLeasedAt(), ExpiresAt: l.GetExpiresAt(), LentBy: l.GetLentBy(), UntilRevoked: l.GetUntilRevoked(),
			}
		}
	case "stream_open":
		m, err := read[nexusv1.RemoteDeviceStreamOpenFrame](b)
		if err != nil {
			return f, err
		}
		f.StreamID, f.DeviceID, f.Generation = m.GetStreamId(), m.GetDeviceId(), m.GetLeaseGeneration()
		f.LeaseID, f.Kind, f.Recipient = m.GetLeaseId(), m.GetKind(), m.GetRecipient()
	case "stream_close":
		m, err := read[nexusv1.RemoteDeviceStreamCloseFrame](b)
		if err != nil {
			return f, err
		}
		f.StreamID, f.Reason = m.GetStreamId(), m.GetReason()
	case "error":
		m, err := read[nexusv1.RemoteDeviceTunnelErrorFrame](b)
		if err != nil {
			return f, err
		}
		f.Code, f.Message = m.GetCode(), m.GetMessage()
	}
	return f, nil
}

// LeaseDuration is how long a lease runs. Exactly one field is set.
type LeaseDuration struct {
	TTLSec       int32
	ExpiresAt    string // RFC 3339
	UntilRevoked bool
}

// LeaseDevice lends a device to a VM or a job.
func LeaseDevice(vmID, jobID string, d LeaseDuration) ([]byte, error) {
	return protowire.Marshal(&nexusv1.LeaseRemoteDeviceRequest{
		VmId: vmID, JobId: jobID, TtlSec: d.TTLSec, ExpiresAt: d.ExpiresAt, UntilRevoked: d.UntilRevoked,
	})
}

// ExtendDeviceLease gives a lease a new duration.
func ExtendDeviceLease(leaseID string, d LeaseDuration) ([]byte, error) {
	return protowire.Marshal(&nexusv1.ExtendRemoteDeviceLeaseRequest{
		LeaseId: leaseID, TtlSec: d.TTLSec, ExpiresAt: d.ExpiresAt, UntilRevoked: d.UntilRevoked,
	})
}
