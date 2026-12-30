// SPDX-License-Identifier: Apache-2.0

package devicebridge

import (
	"maps"
	"slices"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// heldLease is the current lease of a device.
type heldLease struct {
	wire.DeviceLease
	generation uint64 // 0 from an older Nexus
}

// fence decides for one connection which lease of a device is current and which
// streams belong to it: "Lease fence" and "Stream binding" in Work-Fort/Proto's
// remote_device_tunnel.proto. Only "lease_updated" makes a lease current, and a
// lease that ended, was replaced or lost its device never comes back.
//
// Its methods return the devices whose lease has ended, for their streams to end.
type fence struct {
	offered []LocalDevice // the last "register"
	devices map[string]LocalDevice
	leases  map[string]heldLease
	// lastID and highest outlive the lease and the registration.
	lastID  map[string]string
	highest map[string]uint64
	// bound: Nexus has sent a generation or a binding, so what has none is refused.
	bound bool
}

func newFence() *fence {
	return &fence{
		devices: map[string]LocalDevice{}, leases: map[string]heldLease{},
		lastID: map[string]string{}, highest: map[string]uint64{},
	}
}

// keep drops the devices that still doesn't hold for.
func (f *fence) keep(still func(id string, d LocalDevice) bool) (ended []string) {
	for _, id := range slices.Sorted(maps.Keys(f.devices)) {
		if !still(id, f.devices[id]) {
			delete(f.devices, id)
			delete(f.leases, id)
			ended = append(ended, id)
		}
	}
	return ended
}

// find needs both the kind and the serial: a phone and a serial port may have the
// same serial, and what is allowed for one says nothing about the other.
func (f *fence) find(kind, serial string) (LocalDevice, bool) {
	i := slices.IndexFunc(f.offered, func(d LocalDevice) bool { return d.Kind == kind && d.Serial == serial })
	if kind == "" || serial == "" || i < 0 {
		return LocalDevice{}, false
	}
	return f.offered[i], true
}

func (f *fence) offer(devices []LocalDevice) (ended []string) {
	f.offered = devices
	return f.keep(func(_ string, d LocalDevice) bool {
		now, ok := f.find(d.Kind, d.Serial)
		return ok && now.LocalID == d.LocalID
	})
}

func (f *fence) registered(devices []wire.RegisteredDevice) (ended []string) {
	accepted := map[string]LocalDevice{}
	for _, r := range devices {
		d, ok := f.find(r.Kind, r.Serial)
		if ok && r.ID != "" && (r.LocalID == "" || r.LocalID == d.LocalID) {
			accepted[r.ID] = d
		}
	}
	ended = f.keep(func(id string, d LocalDevice) bool { return accepted[id].LocalID == d.LocalID })
	maps.Copy(f.devices, accepted)
	return ended
}

// end takes the lease away; its generation stays used up.
func (f *fence) end(id string) (ended []string) {
	if _, ok := f.leases[id]; !ok {
		return nil
	}
	delete(f.leases, id)
	return []string{id}
}

func (f *fence) leaseUpdated(id string, generation uint64, lease *wire.DeviceLease) (ended []string) {
	if lease != nil && lease.DeviceID != id {
		return nil
	}
	f.bound = f.bound || generation != 0
	current, held := f.leases[id]
	switch {
	case generation == 0 && lease == nil:
		return f.end(id) // without lowering highest
	case generation == 0 && f.bound, generation < f.highest[id]:
		return nil
	case lease == nil:
		f.highest[id] = generation
		return f.end(id)
	case generation != 0 && generation == f.highest[id]:
		if held && lease.LeaseID == current.LeaseID && lease.Lessee == current.Lessee && lease.LentBy == current.LentBy {
			f.leases[id] = heldLease{*lease, generation}
		}
		return nil
	case generation != 0 && lease.LeaseID == f.lastID[id]:
		return nil
	}
	f.highest[id] = generation
	if _, ok := f.devices[id]; !ok {
		return nil
	}
	if !held || lease.LeaseID != current.LeaseID {
		ended = f.end(id)
	}
	f.leases[id], f.lastID[id] = heldLease{*lease, generation}, lease.LeaseID
	return ended
}

// admits tells whether a "stream_open" is for the device's current lease.
func (f *fence) admits(open wire.DeviceFrame) bool {
	unbound := open.LeaseID == "" && open.Generation == 0 && open.Kind == "" && open.Recipient == ""
	f.bound = f.bound || !unbound
	device, registered := f.devices[open.DeviceID]
	lease, held := f.leases[open.DeviceID]
	if !registered || !held {
		return false
	}
	if unbound {
		// An older Nexus. Only phones were lent before the binding existed.
		return !f.bound && device.Kind == adbKind
	}
	return open.LeaseID != "" && open.Generation != 0 && open.Kind != "" && open.Recipient != "" &&
		open.Kind == device.Kind && open.LeaseID == lease.LeaseID && open.Generation == lease.generation &&
		open.Recipient == lease.Lessee && open.Recipient != lease.LentBy
}
