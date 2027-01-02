// SPDX-License-Identifier: Apache-2.0

// Package thiscomputer is the desktop's side of a computer that a Fort manages: whether
// one does, enrolling through the root service's one action, and the notice before a
// restart. It can't end an enrollment: nothing here or in the service does.
package thiscomputer

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/deviceipc"
	"github.com/Work-Fort/Scope/go/scope/internal/wire/sentinelv1"
)

// Service is how a Fort's Pylon names Devices.
const Service = "sentinel"

// Fort is one that the user is signed in to and that has Devices.
type Fort struct {
	ID   string `json:"id"` // the app's own, and not the Fort's
	Name string `json:"name"`
}

// Options are what it needs from the rest of the app.
type Options struct {
	Forts func(ctx context.Context) []Fort
	// Call asks a Fort's Devices as the user.
	Call func(ctx context.Context, fort, method, path string, body []byte) (status int, answer []byte, err error)
	// Address is where the Fort's devices connect, as far as the app knows.
	Address func(ctx context.Context, fort string) string
	// Changed is called after the state or the notice changed.
	Changed func()
	// Now is the clock.
	Now func() time.Time

	// For tests: the service's files, who they have to belong to, and the action.
	socket, file string
	owner        uint32
	authorize    func(ctx context.Context, request []byte, answer func(deviceipc.EnrollAnswer)) error
}

// State is whether a Fort manages this computer.
type State string

const (
	// Unsupported: not Linux.
	Unsupported State = "unsupported"
	NotManaged  State = "not_managed"
	Managed     State = "managed"
	// Checking: the Fort may have taken the computer, and the service is finding out.
	Checking State = "checking"
)

// Status is what Settings shows.
type Status struct {
	State    State  `json:"state"`
	FortName string `json:"fort_name,omitempty"`
	// CanEnroll: a Fort of the user has Devices.
	CanEnroll bool `json:"can_enroll"`
}

// Computer follows the service.
type Computer struct {
	o    Options
	wake chan struct{}

	mu      sync.Mutex
	local   *sentinelv1.LocalDeviceStatus // never nil
	send    func(*sentinelv1.RestartDecision) error
	changed chan struct{} // closed with each change
	restart *countdown
	listed  listed
}

// listed is the Fort that manages the computer, as the user's list of Forts has it. Its name
// there may be another one than the Fort's own, and the app shows one name per Fort.
type listed struct{ device, fort, name string }

// countdown is the minute after "Restart now".
type countdown struct {
	notice string
	at     time.Time
	timer  *time.Timer
}

// New needs a Run.
func New(o Options) *Computer {
	if o.Now == nil {
		o.Now = time.Now
	}
	c := &Computer{o: o, wake: make(chan struct{}, 1), local: &sentinelv1.LocalDeviceStatus{}, changed: make(chan struct{})}
	c.init()
	return c
}

func stateOf(s *sentinelv1.LocalDeviceStatus) State {
	switch {
	case !supported:
		return Unsupported
	case s.FortId == "" && s.FortDisplayName == "":
		return NotManaged
	case s.State == sentinelv1.DeviceUnspecified:
		return Checking
	}
	return Managed
}

// Status asks the service's file when the service itself isn't there.
func (c *Computer) Status(ctx context.Context) Status {
	c.refresh()
	c.mu.Lock()
	s, fort := Status{State: stateOf(c.local), FortName: c.fortName()}, ""
	if c.listed.device == c.local.DeviceId {
		fort = c.listed.fort
	}
	c.mu.Unlock()
	if s.State == NotManaged {
		s.FortName, s.CanEnroll = "", len(c.o.Forts(ctx)) > 0
	} else if fort != "" {
		// The user may have renamed it.
		for _, f := range c.o.Forts(ctx) {
			if f.ID == fort {
				s.FortName = c.list(f)
			}
		}
	}
	return s
}

// fortName is the name in the user's list, or else the Fort's own. With the lock.
func (c *Computer) fortName() string {
	if c.listed.name != "" && c.listed.device == c.local.DeviceId {
		return c.listed.name
	}
	return c.local.FortDisplayName
}

// list keeps which of the user's Forts manages the computer, and has its name to show.
func (c *Computer) list(f Fort) string {
	c.mu.Lock()
	if stateOf(c.local) == Managed && c.local.DeviceId != "" {
		c.listed = listed{c.local.DeviceId, f.ID, f.Name}
	}
	name := c.fortName()
	c.mu.Unlock()
	return name
}

// findFort asks the user's Forts which one has this computer, until one says so.
func (c *Computer) findFort(ctx context.Context) {
	for {
		c.mu.Lock()
		id, changed := c.local.DeviceId, c.changed
		if stateOf(c.local) != Managed || c.listed.device == id {
			id = ""
		}
		c.mu.Unlock()
		if id != "" {
			asking, cancel := context.WithTimeout(ctx, 15*time.Second)
			if f, _ := c.device(asking, id); f.ID != "" {
				c.list(f)
				c.o.Changed()
			}
			cancel()
		}
		t := time.NewTimer(time.Minute)
		select {
		case <-ctx.Done():
			t.Stop()
			return
		case <-changed:
		case <-t.C:
		}
		t.Stop()
	}
}

// device looks for this computer in the user's Forts. Without one the Fort is empty.
func (c *Computer) device(ctx context.Context, id string) (Fort, *sentinelv1.Device) {
	for _, f := range c.o.Forts(ctx) {
		var got sentinelv1.GetDeviceResponse
		if c.read(ctx, f.ID, "/v1/devices/"+url.PathEscape(id), &got) && got.Device.GetDeviceId() == id {
			return f, got.Device
		}
	}
	return Fort{}, nil
}

func (c *Computer) read(ctx context.Context, fort, path string, out sentinelv1.Message) bool {
	status, answer, err := c.o.Call(ctx, fort, http.MethodGet, path, nil)
	return err == nil && status == http.StatusOK && sentinelv1.Decode(answer, out) == nil
}

// set takes a new status of the service. send is nil without a connection.
func (c *Computer) set(s *sentinelv1.LocalDeviceStatus, send func(*sentinelv1.RestartDecision) error) {
	c.mu.Lock()
	c.send = send
	if sentinelv1.Equal(s, c.local) {
		c.mu.Unlock()
		return
	}
	c.local = s
	if c.restart != nil && s.GetRestartNotice().GetNoticeId() != c.restart.notice {
		c.restart.timer.Stop() // called off by the Fort
		c.restart = nil
	}
	c.tell()
	c.mu.Unlock()
	c.o.Changed()
}

// tell wakes everybody who waits for a change. With the lock.
func (c *Computer) tell() {
	close(c.changed)
	c.changed = make(chan struct{})
}

// Details are what the Fort knows about this computer. Empty: unknown.
type Details struct {
	FortName string `json:"fort_name"`
	Name     string `json:"name"`
	// Type is the name of its type. NoType: it has none.
	Type        string `json:"type"`
	NoType      bool   `json:"no_type"`
	Enrolled    string `json:"enrolled_at"`
	LastContact string `json:"last_contact_at"`
}

// Details asks the user's Forts. Who manages the computer may be none of them.
func (c *Computer) Details(ctx context.Context) Details {
	c.mu.Lock()
	id := c.local.DeviceId
	d := Details{FortName: c.fortName()}
	c.mu.Unlock()
	if id == "" {
		return d
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	f, device := c.device(ctx, id)
	if device == nil {
		return d
	}
	at := func(t *sentinelv1.Timestamp) string {
		if t == nil {
			return ""
		}
		return t.AsTime().Format(time.RFC3339)
	}
	d.FortName = c.list(f)
	d.Name, d.Enrolled, d.LastContact = device.Hostname, at(device.EnrolledAt), at(device.LastSeenAt)
	if class := device.GetClassId(); class == "" {
		d.NoType = true
	} else {
		var k sentinelv1.GetDeviceClassResponse
		if c.read(ctx, f.ID, "/v1/device-classes/"+url.PathEscape(class), &k) {
			d.Type = k.DeviceClass.GetName()
		}
	}
	return d
}

// Result is how a try to enroll ended. Apart from these it is a deviceipc.Outcome.
type Result string

const (
	// NeedsCode: the user may not enroll for this Fort, so an admin of it has to give a code.
	NeedsCode Result = "needs_code"
	// NoPassword: the system's window for the admin's password was closed.
	NoPassword Result = "no_password"
)

// Enrolling is one window to enroll this computer.
type Enrolling struct {
	c *Computer

	mu    sync.Mutex
	busy  bool
	begun map[string]*sentinelv1.BeginEnrollmentResponse // codes that weren't used, by fort
	end   chan Result                                    // after Checking
}

// Enrolling starts one.
func (c *Computer) Enrolling() *Enrolling {
	return &Enrolling{c: c, begun: map[string]*sentinelv1.BeginEnrollmentResponse{}}
}

// Enroll asks the Fort for a code, if there is none from an admin, and then the service.
// ctx ends with the window. It answers Checking once, and then Wait has the end.
func (e *Enrolling) Enroll(ctx context.Context, fort, code string) (Result, error) {
	known := false
	for _, f := range e.c.o.Forts(ctx) {
		known = known || f.ID == fort
	}
	if !known {
		return "", errors.New("this Fort has no Devices for the user")
	}
	e.mu.Lock()
	if e.busy {
		e.mu.Unlock()
		return "", errors.New("it is enrolling already")
	}
	e.busy = true
	e.mu.Unlock()
	free := func() {
		e.mu.Lock()
		e.busy = false
		e.mu.Unlock()
	}

	req := deviceipc.EnrollRequest{Host: e.c.o.Address(ctx, fort), Code: strings.TrimSpace(code)}
	if req.Code == "" {
		b, result := e.begin(ctx, fort)
		if b == nil {
			free()
			return result, nil
		}
		req = deviceipc.EnrollRequest{Host: b.SentinelEndpoint, Code: b.EnrollmentCode, FortID: b.FortId}
	}
	body, err := json.Marshal(req)
	if err != nil {
		free()
		return "", err
	}
	checking, end := make(chan struct{}), make(chan Result, 1)
	go func() {
		defer free()
		last := deviceipc.EnrollAnswer{}
		err := e.c.o.authorize(ctx, body, func(a deviceipc.EnrollAnswer) {
			if a.Outcome == deviceipc.Checking && last.Outcome != deviceipc.Checking {
				close(checking)
			}
			last = a
		})
		if last.Outcome != "" {
			// The service had the code.
			e.mu.Lock()
			delete(e.begun, fort)
			e.mu.Unlock()
		}
		e.c.poke()
		switch {
		case last.Outcome != "":
			end <- Result(last.Outcome)
		case errors.Is(err, errNotAuthorized):
			end <- NoPassword
		default:
			slog.Warn("this computer: not enrolled", "error", err)
			end <- Result(deviceipc.Failed)
		}
	}()
	select {
	case r := <-end:
		return r, nil
	case <-checking:
		e.mu.Lock()
		e.end = end
		e.mu.Unlock()
		return Result(deviceipc.Checking), nil
	}
}

// begin is nil with a Result when there is no code.
func (e *Enrolling) begin(ctx context.Context, fort string) (*sentinelv1.BeginEnrollmentResponse, Result) {
	e.mu.Lock()
	b := e.begun[fort]
	e.mu.Unlock()
	// One that lasts as long as it takes to type a password.
	if b != nil && b.ExpiresAt.AsTime().After(e.c.o.Now().Add(2*time.Minute)) {
		return b, ""
	}
	body, err := sentinelv1.Encode(&sentinelv1.BeginEnrollmentRequest{})
	if err != nil {
		return nil, Result(deviceipc.Failed)
	}
	status, answer, err := e.c.o.Call(ctx, fort, http.MethodPost, "/v1/enrollments", body)
	b = new(sentinelv1.BeginEnrollmentResponse)
	switch {
	case err == nil && status == http.StatusForbidden:
		return nil, NeedsCode
	case err != nil || status < 200 || status > 299 || sentinelv1.Decode(answer, b) != nil || b.EnrollmentCode == "" || b.SentinelEndpoint == "" || b.FortId == "":
		slog.Warn("this computer: no code from the Fort", "status", status, "error", err)
		return nil, Result(deviceipc.Unreachable)
	}
	e.mu.Lock()
	e.begun[fort] = b
	e.mu.Unlock()
	return b, ""
}

// Wait has the end after Checking, which the service may find out only later.
func (e *Enrolling) Wait(ctx context.Context) (Result, error) {
	e.mu.Lock()
	end := e.end
	e.mu.Unlock()
	if end == nil {
		return "", errors.New("there is nothing to wait for")
	}
	select {
	case <-ctx.Done():
		return "", ctx.Err()
	case r := <-end:
		end <- r // for another Wait
		if r != Result(deviceipc.Checking) {
			return r, nil
		}
	}
	// Only the service knows now. It has just been started.
	for {
		e.c.refresh()
		e.c.mu.Lock()
		state, changed := stateOf(e.c.local), e.c.changed
		e.c.mu.Unlock()
		switch state {
		case Managed:
			return Result(deviceipc.Enrolled), nil
		case NotManaged:
			return Result(deviceipc.BadCode), nil
		}
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-changed:
		case <-time.After(5 * time.Second):
		}
	}
}

// Notice is an announced restart.
type Notice struct {
	FortName string `json:"fort_name"`
	Reason   string `json:"reason"`
	At       string `json:"at"`
	Urgent   bool   `json:"urgent"`
	// Until is the latest time, or "".
	Until string `json:"until,omitempty"`
	// Later are the choices of "Later…", none of them before At or after Until.
	Later []Later `json:"later"`
	// Restarting is when the computer restarts after "Restart now", or "".
	Restarting string `json:"restarting,omitempty"`
}

// Later is one choice. Hours is 0 for the latest time.
type Later struct {
	Hours int    `json:"hours"`
	Until string `json:"until"`
}

// notice is nil if there is none. With the lock.
func (c *Computer) notice() *sentinelv1.RestartNotice {
	n := c.local.RestartNotice
	if n == nil || n.ScheduledAt == nil || stateOf(c.local) != Managed {
		return nil
	}
	return n
}

// Notice is nil if no restart is announced.
func (c *Computer) Notice() *Notice {
	c.mu.Lock()
	defer c.mu.Unlock()
	n := c.notice()
	if n == nil {
		return nil
	}
	at := n.ScheduledAt.AsTime()
	out := &Notice{FortName: c.fortName(), Reason: n.Reason, At: at.Format(time.RFC3339), Urgent: n.UrgentNoDeferral || n.DeferUntil == nil, Later: []Later{}}
	if c.restart != nil {
		out.Restarting = c.restart.at.UTC().Format(time.RFC3339)
	}
	if out.Urgent {
		return out
	}
	latest := n.DeferUntil.AsTime()
	out.Until = latest.Format(time.RFC3339)
	for _, hours := range []int{1, 4} {
		if t := c.o.Now().Add(time.Duration(hours) * time.Hour); t.After(at) && t.Before(latest) {
			out.Later = append(out.Later, Later{hours, t.UTC().Format(time.RFC3339)})
		}
	}
	if latest.After(at) && latest.After(c.o.Now()) {
		out.Later = append(out.Later, Later{0, out.Until})
	}
	return out
}

// NoticeKey is another one for each notice and each time, and "" without one.
func (c *Computer) NoticeKey() (key string, at time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	n := c.notice()
	if n == nil {
		return "", time.Time{}
	}
	at = n.ScheduledAt.AsTime()
	return n.NoticeId + " " + at.Format(time.RFC3339), at
}

// Later puts the restart off. The service checks the time.
func (c *Computer) Later(until time.Time) error {
	c.mu.Lock()
	n, send := c.notice(), c.send
	c.mu.Unlock()
	if n == nil || send == nil {
		return errors.New("there is no restart to put off")
	}
	return send(&sentinelv1.RestartDecision{NoticeId: n.NoticeId, Choice: sentinelv1.ChoiceDefer, DeferUntil: sentinelv1.At(until)})
}

// RestartNow restarts in a minute, unless Cancel comes first.
func (c *Computer) RestartNow() error {
	c.mu.Lock()
	n := c.notice()
	if n == nil || c.send == nil {
		c.mu.Unlock()
		return errors.New("there is no restart to start")
	}
	if c.restart == nil {
		r := &countdown{notice: n.NoticeId, at: c.o.Now().Add(time.Minute)}
		r.timer = time.AfterFunc(time.Minute, func() { c.fire(r) })
		c.restart = r
	}
	c.mu.Unlock()
	c.o.Changed()
	return nil
}

func (c *Computer) fire(r *countdown) {
	c.mu.Lock()
	send := c.send
	if c.restart != r {
		c.mu.Unlock()
		return // cancelled just now
	}
	c.mu.Unlock()
	err := errors.New("the service isn't there")
	if send != nil {
		err = send(&sentinelv1.RestartDecision{NoticeId: r.notice, Choice: sentinelv1.ChoiceRestartNow})
	}
	if err == nil {
		// It ends with the computer. If that is still here, something holds it up.
		c.mu.Lock()
		defer c.mu.Unlock()
		if c.restart == r {
			r.timer = time.AfterFunc(2*time.Minute, c.CancelRestart)
		}
		return
	}
	slog.Warn("this computer: no restart", "error", err)
	c.CancelRestart()
}

// CancelRestart goes back to the notice before.
func (c *Computer) CancelRestart() {
	c.mu.Lock()
	if c.restart != nil {
		c.restart.timer.Stop()
		c.restart = nil
	}
	c.mu.Unlock()
	c.o.Changed()
}

// poke looks at the service right away.
func (c *Computer) poke() {
	select {
	case c.wake <- struct{}{}:
	default:
	}
}

var errNotAuthorized = errors.New("no admin's password")

// answers calls answer for each line that is one.
func answers(out []byte, answer func(deviceipc.EnrollAnswer)) {
	var a deviceipc.EnrollAnswer
	if json.Unmarshal(bytes.TrimSpace(out), &a) == nil && a.Outcome != "" {
		answer(a)
	}
}
