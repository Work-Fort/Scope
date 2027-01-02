// SPDX-License-Identifier: Apache-2.0

package devicebridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

// Nexus reaches the service of the default fort, signed in.
type Nexus interface {
	Call(ctx context.Context, service, method, path string, body []byte) (status int, answer []byte, err error)
	// Dial's errors are shown to the user, so they must not contain secrets.
	Dial(ctx context.Context, service, path string) (*websocket.Conn, error)
}

type Options struct {
	Nexus Nexus
	// Fort is the fort of Nexus, and what the user calls it. Optional.
	Fort func() (fort, name string)
	// FortID tells the fort from every other one, also from a later one with its name.
	// Optional: without it that is Fort's.
	FortID func() string
	// Ready returns NoSession or NoNexus while there is nothing to connect to,
	// and anything else to connect. Optional: without it the status says Offline.
	Ready func(ctx context.Context) ConnectionState
	// RefreshServices fetches the fort's services again after failed connects, as
	// Nexus may have moved. Optional.
	RefreshServices func(ctx context.Context)
	// ConfigDir has device-bridge.json.
	ConfigDir string
	// Emit sends the page StatusEvent.
	Emit func(event string, detail any)
	// OnStatus also gets each change, for the tray. Optional. Neither it nor Emit
	// may turn the bridge on or off before it returns.
	OnStatus func(Status)
	// Transport is NewUSB() by default.
	Transport Transport
	// Serial is the serial ports; see SerialLocalID. Optional.
	Serial Transport
	// Browsers are the browsers; see BrowserLocalID. Optional.
	Browsers Transport
	// Shells are the shells; see ShellLocalID. Optional.
	Shells Shells
	// ShellsOnly is for a system where the app shares nothing else. Then Transport, Serial
	// and Browsers aren't used.
	ShellsOnly bool
	// Listen is the address of the TCP bridge; ListenEnv by default.
	Listen string
	Log    *slog.Logger
}

type Bridge struct {
	nexus      Nexus
	fort       func() (fort, name string)
	fortID     func() string
	ready      func(context.Context) ConnectionState
	refresh    func(context.Context)
	dir        string
	listen     string
	log        *slog.Logger
	transport  Transport
	browsers   Transport // nil without
	shells     Shells    // nil without
	shellsOnly bool
	shared     *shared
	timing     timing
	minBackoff time.Duration

	// cuts reaches the running session, if there is one.
	cuts chan cutRequest
	// rescan holds one request to look at the devices now.
	rescan chan struct{}
	// saving keeps the file and the switches in the same order.
	saving sync.Mutex
}

// New reads the switches; nothing else happens before Run.
func New(o Options) *Bridge {
	switch {
	case o.ShellsOnly:
		o.Transport, o.Serial, o.Browsers, o.Listen = nothing{}, nil, nil, ""
	case o.Transport == nil:
		o.Transport = NewUSB()
	}
	b := &Bridge{browsers: o.Browsers, shells: o.Shells, shellsOnly: o.ShellsOnly}
	kindOn := func(kind string) func() bool { return func() bool { return b.shared.kindOn(kind) } }
	o.Transport = switched{o.Transport, kindOn(adbKind)}
	if o.Serial != nil {
		o.Transport = withKind{o.Transport, serialPrefix, switched{o.Serial, kindOn(SerialKind)}}
	}
	if o.Browsers != nil {
		o.Transport = withKind{o.Transport, browserPrefix, o.Browsers}
	}
	if o.Shells != nil {
		o.Transport = withKind{o.Transport, shellPrefix, switched{o.Shells, kindOn(ShellKind)}}
	}
	if o.Log == nil {
		o.Log = slog.Default()
	}
	if o.Listen == "" && !o.ShellsOnly {
		o.Listen = os.Getenv(ListenEnv)
	}
	if o.Fort == nil {
		o.Fort = func() (string, string) { return "", "" }
	}
	b.nexus, b.fort, b.ready, b.refresh, b.dir = o.Nexus, o.Fort, o.Ready, o.RefreshServices, o.ConfigDir
	if b.fortID = o.FortID; b.fortID == nil {
		b.fortID = func() string { fort, _ := o.Fort(); return fort }
	}
	b.listen, b.log, b.transport = strings.TrimSpace(o.Listen), o.Log, newExclusive(o.Transport)
	b.timing, b.minBackoff = defaultTiming, minBackoff
	b.cuts, b.rescan = make(chan cutRequest), make(chan struct{}, 1)
	on := readSwitches(o.ConfigDir)
	if o.ShellsOnly {
		on.phones, on.serial, on.browsers = false, false, false
	}
	if o.Shells == nil {
		on.shells = false
	} else {
		if on.shellFort != b.fortID() {
			on.forgetShells()
		}
		o.Shells.SetAccount(on.account)
	}
	b.shared = newShared(on, func(s Status) {
		s.Fort, s.FortName = o.Fort()
		if o.Emit != nil {
			o.Emit(StatusEvent, s)
		}
		if o.OnStatus != nil {
			o.OnStatus(s)
		}
	})
	b.shared.status.ShellsOnly, b.shared.status.Shells = o.ShellsOnly, b.shellState()
	b.shared.settle()
	return b
}

// Run shares the devices that are on until ctx ends, and returns once every stream is cut.
func (b *Bridge) Run(ctx context.Context) {
	var work sync.WaitGroup
	if b.listen != "" {
		work.Go(func() { b.runLocal(ctx, b.listen) })
	}
	b.supervise(ctx)
	work.Wait()
}

func (b *Bridge) Status() Status {
	s := b.shared.snapshot()
	s.Fort, s.FortName = b.fort()
	return s
}

// Rescan looks at the devices now, not only at the next poll. It doesn't wait.
func (b *Bridge) Rescan() {
	select {
	case b.rescan <- struct{}{}:
	default: // one is on its way
	}
}

// LeaseOf is the current lease of a registered phone, or nil.
func (b *Bridge) LeaseOf(deviceID string) *Lease {
	for _, d := range b.Status().Devices {
		if d.DeviceID != nil && *d.DeviceID == deviceID {
			return d.Lease
		}
	}
	return nil
}

// cut waits until the session has cut the streams; without one there are none.
func (b *Bridge) cut(ctx context.Context, c cutRequest) {
	on, _ := b.shared.enabled()
	t := time.NewTimer(5 * time.Second)
	defer t.Stop()
	for b.Status().Connection == Connected {
		select {
		case b.cuts <- c:
			return
		case <-on.Done():
			return
		case <-ctx.Done():
			return
		case <-t.C:
			return
		case <-time.After(50 * time.Millisecond): // the session may have ended
		}
	}
}

// Commands are what the page may call. None of them shares a shell: see shells.go.
var Commands = []string{
	"get_device_bridge_status",
	"set_device_bridge_enabled",
	"set_device_kind_enabled",
	"set_device_sharing_enabled",
	"lend_device",
	"extend_device_loan",
	"take_back_device",
	"lend_device_locally",
	"take_back_local_device",
	"check_shell_account",
}

func (b *Bridge) Invoke(ctx context.Context, command string, args json.RawMessage) (any, error) {
	var a struct {
		Enabled  *bool  `json:"enabled"`
		Kind     string `json:"kind"`
		DeviceID string `json:"deviceId"`
		LocalID  string `json:"localId"`
		LeaseID  string `json:"leaseId"`
		VMID     string `json:"vmId"`
		JobID    string `json:"jobId"`
		// How long: one of the two.
		Seconds      uint64 `json:"seconds"`
		UntilRevoked bool   `json:"untilRevoked"`
	}
	if len(args) > 0 {
		if err := json.Unmarshal(args, &a); err != nil {
			return nil, fmt.Errorf("invalid arguments for %s: %w", command, err)
		}
	}
	missing := func(name string) error { return fmt.Errorf("%s needs %q", command, name) }
	switch command {
	case "get_device_bridge_status":
		return b.Status(), nil
	case "set_device_bridge_enabled", "set_device_kind_enabled", "set_device_sharing_enabled":
		if a.Enabled == nil {
			return nil, missing("enabled")
		}
		var s Status
		var err error
		switch command {
		case "set_device_kind_enabled":
			s, err = b.SetKindEnabled(a.Kind, *a.Enabled)
		case "set_device_sharing_enabled":
			s, err = b.SetDeviceEnabled(a.LocalID, *a.Enabled)
		default:
			s, err = b.SetEnabled(*a.Enabled)
		}
		if err != nil {
			return nil, err
		}
		return s, nil
	case "lend_device", "extend_device_loan", "lend_device_locally":
		if (a.Seconds == 0) != a.UntilRevoked {
			return nil, fmt.Errorf("%s needs either %q or %q", command, "seconds", "untilRevoked")
		}
		d := Duration{a.Seconds, a.UntilRevoked}
		switch command {
		case "lend_device":
			return nil, b.Lend(ctx, a.DeviceID, a.VMID, a.JobID, d)
		case "extend_device_loan":
			return nil, b.Extend(ctx, a.DeviceID, a.LeaseID, d)
		}
		return nil, b.LendLocally(a.LocalID, d)
	case "check_shell_account":
		return b.CheckShells(ctx)
	case "take_back_local_device":
		b.TakeBackLocally(a.LocalID)
		return nil, nil
	case "take_back_device":
		return nil, b.TakeBack(ctx, a.DeviceID)
	}
	return nil, errors.New("unknown command " + command)
}
