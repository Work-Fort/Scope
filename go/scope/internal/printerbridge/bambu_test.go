// SPDX-License-Identifier: Apache-2.0

package printerbridge

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Work-Fort/Replicator/pkg/driver/bambu"
	mochi "github.com/mochi-mqtt/server/v2"
	"github.com/mochi-mqtt/server/v2/packets"
)

const (
	bambuSerial = "01P00A000000001"
	bambuCode   = "48213907"
	// What the printer says of its Developer Mode.
	modeOn, modeOff = "3EC18FFF9CFF", "3EC1AFFF9CFF"
)

// fakeBambu is a Bambu Lab printer on 127.0.0.1: its announcements, and MQTT with TLS.
type fakeBambu struct {
	t        *testing.T
	mqtt     *mochi.Server
	port     int
	announce string // the address that it announces itself to

	mu       sync.Mutex
	serial   string // what the announcements say
	cert     tls.Certificate
	code     string
	status   map[string]any
	logins   int
	commands []string
	conns    accepted
}

type bambuLogin struct {
	mochi.HookBase
	p *fakeBambu
}

func (h *bambuLogin) ID() string { return "login" }
func (h *bambuLogin) Provides(b byte) bool {
	return b == mochi.OnConnectAuthenticate || b == mochi.OnACLCheck
}
func (h *bambuLogin) OnACLCheck(*mochi.Client, string, bool) bool { return true }
func (h *bambuLogin) OnConnectAuthenticate(c *mochi.Client, pk packets.Packet) bool {
	h.p.mu.Lock()
	defer h.p.mu.Unlock()
	h.p.logins++
	if string(pk.Connect.Username) != "bblp" || string(pk.Connect.Password) != h.p.code {
		return false
	}
	h.p.conns = append(h.p.conns, c)
	return true
}

// selfSigned is a new certificate for a serial number, as the printers make their own.
func selfSigned(t *testing.T, serialNumber string) tls.Certificate {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	c := &x509.Certificate{SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: serialNumber},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, c, c, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}

func newFakeBambu(t *testing.T) *fakeBambu {
	t.Helper()
	p := &fakeBambu{t: t, serial: bambuSerial, cert: selfSigned(t, bambuSerial), code: bambuCode, status: map[string]any{
		"gcode_state": "IDLE", "stg_cur": -1, "print_error": 0, "hms": []any{}, "fun": modeOn,
		"bed_temper": 21.5, "bed_target_temper": 0.0, "nozzle_temper": 22.0, "nozzle_target_temper": 0.0, "subtask_name": "", "gcode_file": ""}}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	p.port = ln.Addr().(*net.TCPAddr).Port
	secure := tls.NewListener(ln, &tls.Config{MinVersion: tls.VersionTLS12, SessionTicketsDisabled: true, GetCertificate: func(*tls.ClientHelloInfo) (*tls.Certificate, error) {
		p.mu.Lock()
		defer p.mu.Unlock()
		c := p.cert
		return &c, nil
	}})
	p.mqtt = mochi.New(&mochi.Options{InlineClient: true, Logger: slog.New(slog.DiscardHandler)})
	for _, err := range []error{p.mqtt.AddHook(&bambuLogin{p: p}, nil), p.mqtt.AddListener(newMQTTListener(secure)), p.mqtt.Serve(),
		p.mqtt.Subscribe("device/"+bambuSerial+"/request", 1, p.onRequest)} {
		if err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() { p.mqtt.Close() })

	free, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	p.announce = free.LocalAddr().String()
	free.Close()
	go func() {
		for ; t.Context().Err() == nil; time.Sleep(10 * time.Millisecond) {
			p.mu.Lock()
			sn := p.serial
			p.mu.Unlock()
			if c, err := net.Dial("udp4", p.announce); err == nil && sn != "" {
				fmt.Fprintf(c, "NOTIFY * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nLocation: 192.0.2.99\r\nNT: urn:bambulab-com:device:3dprinter:1\r\nUSN: %s\r\nDevModel.bambu.com: C12\r\nDevName.bambu.com: Office\r\n\r\n", sn)
				c.Close()
			}
		}
	}()
	return p
}

func (p *fakeBambu) publish(body map[string]any) {
	b, _ := json.Marshal(map[string]any{"print": body})
	go p.mqtt.Publish("device/"+bambuSerial+"/report", b, false, 0)
}

func (p *fakeBambu) onRequest(_ *mochi.Client, _ packets.Subscription, pk packets.Packet) {
	var in map[string]map[string]any
	json.Unmarshal(pk.Payload, &in)
	p.mu.Lock()
	defer p.mu.Unlock()
	if in["pushing"] != nil {
		all := maps.Clone(p.status)
		all["command"], all["msg"] = "push_status", 0
		p.publish(all)
		return
	}
	name := fmt.Sprint(in["print"]["command"])
	p.commands = append(p.commands, name)
	p.publish(map[string]any{"command": name, "sequence_id": in["print"]["sequence_id"], "result": "success", "reason": ""})
}

func (p *fakeBambu) set(f func()) { p.mu.Lock(); defer p.mu.Unlock(); f() }

// mode turns Developer Mode on or off at the printer, which says so.
func (p *fakeBambu) mode(fun string) {
	p.set(func() { p.status["fun"] = fun })
	p.publish(map[string]any{"command": "push_status", "msg": 1, "fun": fun})
}

func (p *fakeBambu) kick() { p.set(p.conns.stop) }

func (p *fakeBambu) got() (logins int, commands []string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.logins, slices.Clone(p.commands)
}

// bambuOptions are the rig's, with a Bambu Lab printer on the network, too.
func (r *rig) bambuOptions(p *fakeBambu) Options {
	o := r.options()
	o.bambu = bambu.Config{MQTTPort: p.port, ReconnectInterval: 20 * time.Millisecond, ConnectTimeout: 2 * time.Second, DiscoveryTimeout: -1,
		Discovery: bambu.DiscoverOptions{Address: p.announce}}
	return o
}

// newBambuRig is a bridge with one paired Bambu Lab printer, id, and no other.
func newBambuRig(t *testing.T) (*rig, *fakeBambu) {
	t.Helper()
	t.Parallel()
	p := newFakeBambu(t)
	r := &rig{t: t, dir: t.TempDir(), printer: newFakePrinter(t), fort: newFakeFort(t), secrets: &memory{m: map[string]string{}}, log: &syncBuffer{}}
	r.printer.set(func() { r.printer.serial = "" }) // it is off
	r.Bridge = New(r.bambuOptions(p))
	r.run()
	r.must(r.Add(t.Context(), "127.0.0.1", "Office", bambuCode))
	r.id = r.Status().Printers[0].ID
	if logins, _ := p.got(); logins != 0 {
		t.Error("the access code was sent to pair the printer")
	}
	return r, p
}

func (r *rig) paired() printer { p, _ := r.find(r.id); return p }

func availability(l *fakeLink) string {
	return strings.TrimPrefix(fmt.Sprint(at(l.last("link_update"), "control_availability")), "PRINTER_CONTROL_AVAILABILITY_")
}

func (r *rig) available(l *fakeLink, want string) {
	r.t.Helper()
	eventually(r.t, "the fort to hear "+want, func() bool { return availability(l) == want })
}

// A test can end while the bridge is still connecting. The fakes have to close cleanly then:
// a race there fails every test that runs at that moment.
func TestFakesCloseWhileConnecting(t *testing.T) {
	for range 50 {
		t.Run("", func(t *testing.T) {
			for _, port := range []int{newFakeBambu(t).port, newFakePrinter(t).mqttPort} {
				for range 4 {
					c, err := net.Dial("tcp", fmt.Sprintf("127.0.0.1:%d", port))
					if err != nil {
						t.Fatal(err)
					}
					t.Cleanup(func() { c.Close() })
				}
			}
		})
	}
}

func TestFindsEveryMaker(t *testing.T) {
	r := newRig(t)
	p := newFakeBambu(t)
	b := New(r.bambuOptions(p))
	found, err := b.Find(t.Context())
	want := []Found{{"127.0.0.1", "Office", "Bambu Lab P1S", "bambu_lan"}, {"127.0.0.1", "Workshop", "Elegoo Centauri Carbon 2", "elegoo_cc2"}}
	if err != nil || !slices.Equal(found, want) {
		t.Errorf("found %+v, %v", found, err)
	}
	if logins, _ := p.got(); logins != 0 {
		t.Error("the search signed in")
	}

	// One kind that can't be looked for doesn't hide the other.
	o := r.bambuOptions(p)
	o.bambu.Discovery.Address = "256.0.0.1:1"
	if found, err := New(o).Find(t.Context()); err != nil || !slices.Equal(found, want[1:]) {
		t.Errorf("without Bambu Lab's: %+v, %v", found, err)
	}
}

func TestBambuModels(t *testing.T) {
	for _, x := range [][3]string{
		{"C12", bambuSerial, "Bambu Lab P1S"}, {"N2S", "", "Bambu Lab A1"}, {"N1", "", "Bambu Lab A1 mini"}, {"3DPrinter-X1-Carbon", "", "Bambu Lab X1 Carbon"},
		{"", "00M00A000000001", "Bambu Lab X1 Carbon"}, {"", "03900A000000001", "Bambu Lab A1"}, // added by its address
		{"at 192.168.1.5", "99900A000000001", "Bambu Lab"}, {"", "", "Bambu Lab"},
	} {
		if got := bambuModel(x[0], x[1]); got != x[2] {
			t.Errorf("%q, %q: %q, want %q", x[0], x[1], got, x[2])
		}
	}
}

func TestBambuPairing(t *testing.T) {
	r, p := newBambuRig(t)
	pairing, err := bambu.Pair(t.Context(), "127.0.0.1", "", bambu.PairOptions{MQTTPort: p.port})
	r.must(err)
	was := r.paired()
	if was.Driver != "bambu_lan" || was.Serial != bambuSerial || was.CertSHA256 != pairing.CertSHA256 || was.SPKISHA256 != pairing.SPKISHA256 || r.Status().Printers[0].Model != "Bambu Lab P1S" {
		t.Errorf("paired: %+v", was)
	}
	l := r.share(false)
	r.state(Connected)
	if got := at(l.all()[0], "hello", "driver"); got != "PRINTER_DRIVER_BAMBU_LAN" {
		t.Errorf("the hello says %v", got)
	}

	// The fort and the page never get what identifies the printer on the network.
	r.fort.mu.Lock()
	raw := r.fort.raw.String()
	r.fort.mu.Unlock()
	status, _ := json.Marshal(r.Status())
	for _, secret := range []string{bambuSerial, bambuCode, "127.0.0.1", was.CertSHA256, was.SPKISHA256} {
		if strings.Contains(raw, secret) || strings.Contains(string(status), secret) || strings.Contains(r.log.String(), secret) {
			t.Errorf("%q left the bridge", secret)
		}
	}

	// Another printer's certificate at the address of the one that the user chose.
	_, err = r.Find(t.Context())
	r.must(err)
	p.set(func() { p.cert = selfSigned(t, "01P00A000000002") })
	if err := r.Add(t.Context(), "127.0.0.1", "Attic", bambuCode); !errors.Is(err, ErrNotFound) {
		t.Errorf("added another one than the chosen: %v", err)
	}

	// Without its pin in the file the printer gets nothing.
	r.must(r.Unshare(r.id))
	file := filepath.Join(r.dir, printersFile)
	data, err := os.ReadFile(file)
	r.must(err)
	data = bytes.ReplaceAll(bytes.ReplaceAll(data, []byte(was.CertSHA256), nil), []byte(was.SPKISHA256), nil)
	r.must(os.WriteFile(file, data, 0o600))
	before, _ := p.got()
	unpinned := New(r.bambuOptions(p))
	ctx, cancel := context.WithTimeout(t.Context(), 300*time.Millisecond)
	defer cancel()
	r.must(unpinned.Share(r.id, testFort))
	unpinned.Run(ctx)
	if logins, _ := p.got(); logins != before {
		t.Error("an unpinned printer got the access code")
	}
}

// The name in a certificate proves nothing: only the paired certificate gets a code, until
// the user connects the printer again.
func TestBambuCertificateChanged(t *testing.T) {
	r, p := newBambuRig(t)
	l := r.share(true)
	r.available(l, "AVAILABLE")
	was := r.paired()
	p.set(func() { p.cert, p.logins = selfSigned(t, bambuSerial), 0 })
	p.kick()
	r.state(PrinterChanged)
	eventually(t, "the fort to hear that control is gone", func() bool { return availability(l) != "AVAILABLE" })
	l.command("late", "pause", object{}, nil)
	if got := l.outcome("late"); !strings.HasPrefix(got, "NOT_SENT") {
		t.Errorf("a command for another printer: %s", got)
	}

	// Neither a new code nor adding it again trusts it.
	if err := r.UpdateCode(t.Context(), r.id, "11111111"); !errors.Is(err, ErrOther) {
		t.Errorf("a new code: %v", err)
	}
	if err := r.Add(t.Context(), "127.0.0.1", "Office", bambuCode); !errors.Is(err, ErrOther) {
		t.Errorf("added again: %v", err)
	}
	if logins, commands := p.got(); logins != 0 || len(commands) != 0 {
		t.Errorf("another certificate got %d logins and %v", logins, commands)
	}
	r.state(PrinterChanged)

	// Connect again, with the code that it has since the reset.
	p.set(func() { p.code = "55555555" })
	if err := r.ConnectAgain(t.Context(), r.id, bambuCode); !errors.Is(err, ErrCodeRefused) {
		t.Errorf("connected again with the old code: %v", err)
	}
	if now := r.paired(); now.CertSHA256 != was.CertSHA256 || now.SPKISHA256 != was.SPKISHA256 || r.code() != bambuCode {
		t.Error("the old pin is gone before the new connection worked")
	}
	r.state(PrinterChanged)
	r.must(r.ConnectAgain(t.Context(), r.id, "55555555"))
	r.state(Connected)
	now := r.paired()
	if now.CertSHA256 == was.CertSHA256 || now.SPKISHA256 == was.SPKISHA256 || now.ID != was.ID || now.Serial != was.Serial || r.code() != "55555555" {
		t.Errorf("connected again: %+v", now)
	}
	if saved, err := readPrinters(r.dir); err != nil || saved[0].CertSHA256 != now.CertSHA256 {
		t.Errorf("not saved: %v", err)
	}

	// Another printer doesn't become this one.
	p.set(func() { p.cert = selfSigned(t, "01P00A000000002") })
	p.kick()
	r.state(PrinterChanged)
	if err := r.ConnectAgain(t.Context(), r.id, "55555555"); !errors.Is(err, ErrOther) {
		t.Errorf("connected to another serial number: %v", err)
	}
	if r.paired().CertSHA256 != now.CertSHA256 {
		t.Error("another printer is trusted")
	}
}

func TestBambuControlAvailability(t *testing.T) {
	r, p := newBambuRig(t)
	p.mode(modeOff)
	l := r.share(false)
	r.available(l, "WATCH_ONLY")
	r.state(Connected) // nothing is wrong with one that is only watched

	r.must(r.AllowControl(r.id, testFort, nil))
	r.available(l, "DEVELOPER_MODE_OFF")
	r.state(DeveloperModeOff)
	if at(l.last("link_update"), "link", "phase") != "LINK_PHASE_UP" || at(l.last("link_update"), "link", "reason") != nil {
		t.Errorf("the link is %v", l.last("link_update"))
	}
	store := newStorage(t)
	for verb, args := range verbs(store.URL + "/file") {
		l.command("off "+verb, verb, args, nil)
		if got := l.outcome("off " + verb); got != "NOT_SENT" || at(l.reply("off "+verb), "error_code") != "developer_mode_off" {
			t.Errorf("%s: %v", verb, l.reply("off "+verb))
		}
	}
	if _, commands := p.got(); len(commands) != 0 || len(store.asked()) != 0 {
		t.Errorf("the printer got %v, and the storage %d requests", commands, len(store.asked()))
	}

	// Turned on at the printer: it clears by itself, on the same connection.
	gen := l.gen()
	p.mode(modeOn)
	r.available(l, "AVAILABLE")
	r.state(Connected)
	for _, verb := range []string{"pause", "resume", "cancel", "emergency_stop"} {
		l.command(verb, verb, object{}, nil)
		if got := l.outcome(verb); got != "ACCEPTED" {
			t.Errorf("%s: %s", verb, got)
		}
	}
	if _, commands := p.got(); !slices.Equal(commands, []string{"pause", "resume", "stop", "stop"}) || l.gen() != gen {
		t.Errorf("the printer got %v", commands)
	}

	p.mode(modeOff)
	r.state(DeveloperModeOff)
	r.must(r.DenyControl(r.id))
	r.available(l, "WATCH_ONLY")
	r.state(Connected)
}

// Replicator takes a printer without an availability as one that can only be watched.
func TestCC2ControlAvailability(t *testing.T) {
	r := newRig(t)
	l := r.share(false)
	r.available(l, "WATCH_ONLY")
	r.must(r.AllowControl(r.id, testFort, nil))
	r.available(l, "AVAILABLE")
	r.state(Connected)
	gen := l.gen()
	r.printer.kick()
	eventually(t, "another connection with control", func() bool { return l.gen() != gen && availability(l) == "AVAILABLE" })
	r.must(r.DenyControl(r.id))
	r.available(l, "WATCH_ONLY")
	for _, f := range l.all() {
		if u := f["link_update"]; u != nil && at(u, "allow_control") != true && at(u, "control_availability") != "PRINTER_CONTROL_AVAILABILITY_WATCH_ONLY" {
			t.Errorf("without control: %v", u)
		}
	}
}
