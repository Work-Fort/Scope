// SPDX-License-Identifier: Apache-2.0

//go:build linux

package thiscomputer

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/deviceipc"
	"github.com/Work-Fort/Scope/go/scope/internal/wire/sentinelv1"
)

const managed = `{"fort_id":"fort_home","fort_display_name":"Home Fort","device_id":"dev_1","state":"DEVICE_STATE_ONLINE"}`

// desk is a Computer with a service and Forts for tests.
type desk struct {
	*Computer
	t     *testing.T
	o     *Options
	calls []string
	// answers of Devices: status and body, by method and path.
	answers map[string]string
	asked   []deviceipc.EnrollRequest
	says    []deviceipc.EnrollAnswer
	err     error
}

func newDesk(t *testing.T) *desk {
	dir, err := os.MkdirTemp("", "tc") // a socket's path is short
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	d := &desk{t: t, answers: map[string]string{}}
	d.Computer = New(Options{
		Forts: func(context.Context) []Fort { return []Fort{{"home", "Home Fort"}, {"work", "Work"}} },
		Call: func(_ context.Context, fort, method, path string, body []byte) (int, []byte, error) {
			call := fort + " " + method + " " + path
			d.calls = append(d.calls, call)
			a, ok := d.answers[call]
			if !ok {
				return 0, nil, errors.New("no connection")
			}
			var status int
			fmt.Sscan(a, &status)
			_, text, _ := strings.Cut(a, " ")
			return status, []byte(text), nil
		},
		Address: func(_ context.Context, fort string) string { return fort + ".example" },
		Changed: func() {},
		socket:  filepath.Join(dir, "s"), file: filepath.Join(dir, "f"), owner: uint32(os.Getuid()),
		authorize: func(_ context.Context, request []byte, answer func(deviceipc.EnrollAnswer)) error {
			var r deviceipc.EnrollRequest
			if err := json.Unmarshal(request, &r); err != nil {
				t.Error(err)
			}
			d.asked = append(d.asked, r)
			for _, a := range d.says {
				answer(a)
			}
			return d.err
		},
	})
	d.o = &d.Computer.o
	return d
}

func (d *desk) write(status string) {
	d.t.Helper()
	if err := os.WriteFile(d.o.file, []byte(status), 0o644); err != nil {
		d.t.Fatal(err)
	}
}

func eventually(t *testing.T, what string, f func() bool) {
	t.Helper()
	for end := time.Now().Add(10 * time.Second); time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
		if f() {
			return
		}
	}
	t.Fatalf("it never happened: %s", what)
}

func TestStatus(t *testing.T) {
	d := newDesk(t)
	if s := d.Status(t.Context()); s != (Status{State: NotManaged, CanEnroll: true}) {
		t.Error(s)
	}
	d.write(managed)
	if s := d.Status(t.Context()); s != (Status{State: Managed, FortName: "Home Fort"}) {
		t.Error(s)
	}
	d.write(`{"fort_id":"fort_home","fort_display_name":"Home Fort","device_id":"dev_1"}`)
	if s := d.Status(t.Context()); s.State != Checking {
		t.Error(s)
	}
	// What can't be read changes nothing.
	d.write(`nonsense`)
	if s := d.Status(t.Context()); s.State != Checking {
		t.Error(s)
	}
	d.write(managed)
	d.o.owner++
	if s := d.Status(t.Context()); s.State != Checking {
		t.Error("another user's file counts:", s)
	}
}

func TestEnroll(t *testing.T) {
	const begin = "home POST /v1/enrollments"
	code := `200 {"enrollment_id":"enr_1","enrollment_code":"7K3M9QWX2RTB","expires_at":"` + time.Now().Add(15*time.Minute).UTC().Format(time.RFC3339) + `","sentinel_endpoint":"https://devices.example","fort_id":"fort_home"}`
	says := func(o ...deviceipc.Outcome) (out []deviceipc.EnrollAnswer) {
		for _, o := range o {
			out = append(out, deviceipc.EnrollAnswer{Outcome: o})
		}
		return out
	}
	t.Run("own right", func(t *testing.T) {
		d := newDesk(t)
		d.answers[begin] = code
		e := d.Enrolling()
		d.err = fmt.Errorf("%w: closed", errNotAuthorized)
		if r, err := e.Enroll(t.Context(), "home", ""); r != NoPassword || err != nil {
			t.Error(r, err)
		}
		// The code wasn't used, so the next try has it too.
		d.err, d.says = nil, says(deviceipc.Enrolled)
		if r, err := e.Enroll(t.Context(), "home", ""); r != Result(deviceipc.Enrolled) || err != nil {
			t.Error(r, err)
		}
		want := deviceipc.EnrollRequest{Host: "https://devices.example", Code: "7K3M9QWX2RTB", FortID: "fort_home"}
		if len(d.calls) != 1 || !slices.Equal(d.asked, []deviceipc.EnrollRequest{want, want}) {
			t.Error(d.calls, d.asked)
		}
	})
	t.Run("an admin's code", func(t *testing.T) {
		d := newDesk(t)
		d.answers[begin] = `403 {"code":"permission_denied"}`
		e := d.Enrolling()
		if r, _ := e.Enroll(t.Context(), "home", " "); r != NeedsCode || len(d.asked) != 0 {
			t.Error(r, d.asked)
		}
		d.says = says(deviceipc.BadCode)
		if r, _ := e.Enroll(t.Context(), "home", " 7k3m-9qwx "); r != Result(deviceipc.BadCode) {
			t.Error(r)
		}
		if !slices.Equal(d.asked, []deviceipc.EnrollRequest{{Host: "home.example", Code: "7k3m-9qwx"}}) {
			t.Error(d.asked)
		}
	})
	t.Run("no connection", func(t *testing.T) {
		d := newDesk(t)
		if r, _ := d.Enrolling().Enroll(t.Context(), "home", ""); r != Result(deviceipc.Unreachable) || len(d.asked) != 0 {
			t.Error(r, d.asked)
		}
		if _, err := d.Enrolling().Enroll(t.Context(), "other", "x"); err == nil || len(d.asked) != 0 {
			t.Error("a Fort that isn't the user's")
		}
	})
	t.Run("nothing runs", func(t *testing.T) {
		d := newDesk(t)
		d.err = errors.New("not installed")
		if r, _ := d.Enrolling().Enroll(t.Context(), "home", "x"); r != Result(deviceipc.Failed) {
			t.Error(r)
		}
	})
	t.Run("checking", func(t *testing.T) {
		for status, want := range map[string]Result{managed: Result(deviceipc.Enrolled), `{}`: Result(deviceipc.BadCode)} {
			d := newDesk(t)
			d.write(`{"fort_id":"fort_home","fort_display_name":"Home Fort","device_id":"dev_1"}`)
			d.says = says(deviceipc.Checking, deviceipc.Checking)
			e := d.Enrolling()
			r, err := e.Enroll(t.Context(), "home", "x")
			if r != Result(deviceipc.Checking) || err != nil {
				t.Fatal(r, err)
			}
			got := make(chan Result)
			go func() { r, _ := e.Wait(t.Context()); got <- r }()
			select {
			case r := <-got:
				t.Error("it guesses", r)
			case <-time.After(100 * time.Millisecond):
			}
			d.write(status)
			d.refresh()
			if r := <-got; r != want {
				t.Error(r, want)
			}
		}
	})
}

func TestDetails(t *testing.T) {
	d := newDesk(t)
	d.write(managed)
	d.Status(t.Context())
	if got := d.Details(t.Context()); got != (Details{FortName: "Home Fort"}) {
		t.Error("it claims to know", got)
	}
	d.answers["home GET /v1/devices/dev_1"] = `404 {}`
	d.answers["work GET /v1/devices/dev_1"] = `200 {"device":{"device_id":"dev_1","hostname":"kitchen-laptop","enrolled_at":"2027-01-02T10:00:00Z","class_id":"dcl_1"}}`
	d.answers["work GET /v1/device-classes/dcl_1"] = `200 {"device_class":{"id":"dcl_1","name":"Laptops"}}`
	if got := d.Details(t.Context()); got != (Details{FortName: "Work", Name: "kitchen-laptop", Type: "Laptops", Enrolled: "2027-01-02T10:00:00Z"}) {
		t.Error(got)
	}
	d.answers["home GET /v1/devices/dev_1"] = `200 {"device":{"device_id":"dev_1","hostname":"kitchen-laptop"}}`
	if got := d.Details(t.Context()); !got.NoType || got.Type != "" {
		t.Error(got)
	}
}

// The app has one name per Fort: the one in the user's list.
func TestFortName(t *testing.T) {
	d := newDesk(t)
	name := "My cabin"
	d.o.Forts = func(context.Context) []Fort { return []Fort{{"work", "Work"}, {"home", name}} }
	d.write(managed)
	if s := d.Status(t.Context()); s.FortName != "Home Fort" {
		t.Error("no Fort of the list is known to manage it", s)
	}
	d.answers["work GET /v1/devices/dev_1"] = `404 {}`
	d.answers["home GET /v1/devices/dev_1"] = `200 {"device":{"device_id":"dev_1"}}`
	found := make(chan struct{}, 1)
	d.o.Changed = func() { found <- struct{}{} }
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { d.findFort(ctx); close(done) }()
	<-found
	cancel()
	<-done
	d.o.Changed = func() {}
	if s := d.Status(t.Context()); s.FortName != name {
		t.Error(s)
	}
	name = "The cabin"
	if s := d.Status(t.Context()); s.FortName != name {
		t.Error("renamed", s)
	}
	d.write(strings.ReplaceAll(managed, "dev_1", "dev_2"))
	if s := d.Status(t.Context()); s.FortName != "Home Fort" {
		t.Error("another enrollment", s)
	}
}

func TestNotice(t *testing.T) {
	d := newDesk(t)
	l, err := net.Listen("unix", d.o.socket)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	at, latest := time.Now().Add(30*time.Minute).UTC().Truncate(time.Second), time.Now().Add(24*time.Hour).UTC().Truncate(time.Second)
	got := make(chan string, 10)
	say := make(chan string, 10)
	go func() {
		c, err := l.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		go func() {
			for s := range say {
				fmt.Fprintln(c, s)
			}
		}()
		for in := bufio.NewScanner(c); in.Scan(); {
			got <- in.Text()
		}
	}()
	status := func(notice string) string {
		return strings.TrimSuffix(managed, "}") + `,"restart_notice":` + notice + `}`
	}
	say <- status(fmt.Sprintf(`{"notice_id":"rno_1","reason":"Security.","scheduled_at":%q,"defer_until":%q}`, at.Format(time.RFC3339), latest.Format(time.RFC3339)))
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { defer close(done); d.Run(ctx) }()
	defer func() { cancel(); <-done; close(say) }()

	eventually(t, "the notice", func() bool { return d.Notice() != nil })
	n := d.Notice()
	if n.Urgent || n.Reason != "Security." || n.At != at.Format(time.RFC3339) || len(n.Later) != 3 || n.Later[0].Hours != 1 || n.Later[2] != (Later{0, latest.Format(time.RFC3339)}) {
		t.Error(n)
	}
	if err := d.Later(latest); err != nil {
		t.Error(err)
	}
	var c sentinelv1.RestartDecision
	if err := sentinelv1.DecodeStrict([]byte(<-got), &c); err != nil || c.Choice != sentinelv1.ChoiceDefer || !c.DeferUntil.AsTime().Equal(latest) {
		t.Error(&c, err)
	}

	// "Restart now" can be taken back, and only its end says anything to the service.
	if err := d.RestartNow(); err != nil || d.Notice().Restarting == "" {
		t.Error(err, d.Notice())
	}
	d.CancelRestart()
	if d.Notice().Restarting != "" || len(got) != 0 {
		t.Error("it isn't taken back")
	}
	if err := d.RestartNow(); err != nil {
		t.Error(err)
	}
	d.fire(d.restart)
	if err := sentinelv1.DecodeStrict([]byte(<-got), &c); err != nil || c.Choice != sentinelv1.ChoiceRestartNow || c.NoticeId != "rno_1" {
		t.Error(&c, err)
	}
	d.CancelRestart()

	// Times that are no later than the restart aren't offered, and an urgent one has none.
	say <- status(fmt.Sprintf(`{"notice_id":"rno_1","scheduled_at":%q,"defer_until":%q}`, time.Now().Add(5*time.Hour).UTC().Format(time.RFC3339), latest.Format(time.RFC3339)))
	eventually(t, "one choice", func() bool { return len(d.Notice().Later) == 1 })
	say <- status(fmt.Sprintf(`{"notice_id":"rno_2","scheduled_at":%q,"urgent_no_deferral":true}`, at.Format(time.RFC3339)))
	eventually(t, "urgent", func() bool { n := d.Notice(); return n.Urgent && len(n.Later) == 0 && n.Until == "" })
	say <- managed
	eventually(t, "called off", func() bool { return d.Notice() == nil })
	if err := d.RestartNow(); err == nil {
		t.Error("there is nothing to restart for")
	}
}
