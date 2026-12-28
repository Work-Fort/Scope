// SPDX-License-Identifier: Apache-2.0

package local

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/local/stack"
	"github.com/Work-Fort/Scope/go/scope/internal/local/stack/stacktest"
)

// web answers every request of the app; nothing goes to the network.
type web func(r *http.Request) (int, string)

func (w web) RoundTrip(r *http.Request) (*http.Response, error) {
	status, body := w(r)
	return &http.Response{StatusCode: status, Status: http.StatusText(status), Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{}, Request: r}, nil
}

type app struct {
	*harness
	s       *Service
	mu      sync.Mutex
	did     []string
	pushed  []string
	channel string
	bearer  error
}

func (a *app) note(what string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.did = append(a.did, what)
}

// newApp is a Service on the harness's fake engine.
func newApp(t *testing.T) *app {
	h := newHarness(t)
	a := &app{harness: h}
	help := h.helpers()
	s, err := New(Options{
		Paths: h.o.paths,
		HTTP: &http.Client{Transport: web(func(r *http.Request) (int, string) {
			a.mu.Lock()
			defer a.mu.Unlock()
			if r.Method == http.MethodPut {
				a.pushed = append(a.pushed, r.URL.String()+" "+r.Header.Get("Authorization"))
			}
			if r.URL.Host == "updates.example" {
				return 200, a.channel
			}
			return 200, "{}"
		})},
		Connect: func(endpoint string) (stack.Engine, error) {
			if endpoint != "unix:///fake.sock" {
				return nil, stack.Failed("nobody at " + endpoint)
			}
			return h.engine, nil
		},
		Emit: func(event string, detail any) {
			if p := detail.(Progress); p.Step == "done" {
				a.note(event)
			}
		},
		SaveSignIn:   func(_ context.Context, f stack.LocalFortEntry) error { a.note("sign-in " + f.IssuerURL); return nil },
		ClearSession: func(context.Context) { a.note("session cleared") },
		Bearer:       func(_ context.Context, fort string) (string, error) { return "token-" + fort, a.bearer },
		ForgetApps:   func(stack.LocalPaths, *stack.SecretStore) error { a.note("apps forgotten"); return nil },
		ReadTools:    help.readTools, DownloadTools: help.downloadTools, RestartAgent: help.restartAgent,
	})
	check(t, err)
	s.loopback, s.healthInterval = h.net, time.Millisecond
	a.s = s
	return a
}

func (a *app) invoke(command, args string) (string, error) {
	got, err := a.s.Invoke(a.t.Context(), command, json.RawMessage(args))
	if err != nil {
		return "", err
	}
	b, err := json.Marshal(got)
	check(a.t, err)
	return string(b), nil
}

func (a *app) ok(command, args string) string {
	a.t.Helper()
	got, err := a.invoke(command, args)
	if err != nil {
		a.t.Fatalf("%s: %v", command, err)
	}
	return got
}

// installed puts the harness's install where the commands find it.
func (a *app) installed() *app {
	a.t.Helper()
	// As the Service will look at it: Flow's engine socket differs by system.
	a.o.platform = stack.CurrentPlatform()
	cfg := testConfig()
	cfg.EngineEndpoint = "unix:///fake.sock"
	_, err := a.o.init(a.t.Context(), cfg, localUser{name: "kaz"})
	check(a.t, err)
	a.o.paths = a.s.opts.Paths
	return a
}

func TestNewNeedsItsOptions(t *testing.T) {
	_, err := New(Options{})
	fails(t, err)
}

func TestCommandsBeforeSetup(t *testing.T) {
	a := newApp(t)
	equal(t, a.ok("local_status", ""), `{"initialized":false,"port_base":null,"pylon_url":null,"fort":null,"services":[],"keepers":[],"others":[]}`)
	got := a.ok("get_local_stack_updates", "{}")
	if !strings.HasPrefix(got, `{"initialized":false,"pending":false,"components":[],"active_workers":[],"channel":{"applied":[],"error":null},"fingerprint":null,"checked_at":"20`) {
		t.Fatal(got)
	}
	for _, c := range []string{"local_start", "local_stop"} {
		_, err := a.invoke(c, "{}")
		fails(t, err, "run the preflight check first")
	}
	_, err := a.invoke("local_pick_directory", "{}")
	fails(t, err, "unknown command")
	equal(t, len(a.engine.Calls()), 0)
}

func TestInitAndResetCommands(t *testing.T) {
	a := newApp(t)
	// The page names the block; 16180 may be in use on the computer that runs this.
	block, err := stack.SelectPortBlock(a.s.base.PortBlock, nil, stack.LoopbackPortFree)
	if err != nil {
		t.Skip(err)
	}
	issuer := hostPorts{block.Base}.url(svc(a.s.base, "pylon"))
	a.state(func(s *stacktest.State) {
		s.Files[seedFile("scope")] = []byte(strings.Replace(string(scopeSeed()), "http://127.0.0.1:16180", issuer, 1))
	})
	args, _ := json.Marshal(map[string]any{"engineEndpoint": "unix:///fake.sock", "portBase": block.Base, "userName": " kaz ", "maxWorkers": 3})
	fort := a.ok("local_init", string(args))
	if !strings.Contains(fort, `"id":"local","name":"Local WorkFort","local":false,"pylon":"`+issuer) {
		t.Fatal(fort)
	}
	equal(t, a.did, []string{stack.BootProgressEvent, "sign-in " + issuer})
	equal(t, flags(a.engine.Created(localInitContainer).Cmd, "--user-name"), []string{"kaz"})
	equal(t, envOf(a.spec("workfort-flow"), "FLOW_LOCAL_MAX_WORKERS"), "3")
	running, err := a.s.Running(t.Context())
	check(t, err)
	equal(t, running, true)

	_, err = a.invoke("local_reset", `{"confirm":false}`)
	fails(t, err, "confirm to continue")
	_, err = a.invoke("local_reset", `{}`)
	fails(t, err, "confirm to continue")
	a.did = nil
	equal(t, a.ok("local_reset", `{"confirm":true}`), "null")
	equal(t, a.did, []string{"apps forgotten", "session cleared"})
	equal(t, a.names(volumes), nil)
	_, err = a.invoke("local_init", `{"engineEndpoint":"unix:///fake.sock"}`)
	fails(t, err, "arguments of local_init")
}

func TestAnOperationOutlivesItsPageAndRunsAlone(t *testing.T) {
	a := newApp(t).installed()
	unlock, err := a.s.Lock(t.Context())
	check(t, err)
	ctx, gone := context.WithCancel(t.Context())
	gone()
	_, err = a.s.Lock(ctx)
	fails(t, err)
	n := len(a.engine.Calls())
	stopped := make(chan error)
	go func() {
		_, err := a.s.Invoke(ctx, "local_stop", nil)
		stopped <- err
	}()
	equal(t, len(a.engine.Calls()), n)
	unlock()
	unlock() // twice does no harm
	check(t, <-stopped)
	equal(t, a.running("workfort-pylon"), false)
	running, err := a.s.Running(t.Context())
	check(t, err)
	equal(t, running, false)
}

func TestUpdateChannel(t *testing.T) {
	a := newApp(t).installed()
	digest := "sha256:" + strings.Repeat("2", 64)
	a.s.base = a.s.base.Clone()
	a.s.base.UpdateChannel = ptr("https://updates.example/stack.json")
	a.channel = `{"schema":"other","images":{}}`
	if got := a.ok("get_local_stack_updates", ""); !strings.Contains(got, `"error":"unsupported update channel schema other"`) {
		t.Fatal(got)
	}
	a.channel = `{"schema":"workfort.local-stack-channel/v1","images":{"sharkfin":{"image":"ghcr.io/work-fort/sharkfin:v0.132.2","digest":"` + digest + `"}}}`
	got := a.ok("apply_local_stack_updates", `{"allowActiveWorkers":true}`)
	if !strings.HasPrefix(got, `{"status":"updated","updated":["sharkfin"],"warnings":[]`) || !strings.Contains(got, `"applied":["sharkfin"]`) {
		t.Fatal(got)
	}
	// Later starts keep the channel's image.
	want := "ghcr.io/work-fort/sharkfin@" + digest
	equal(t, a.spec("workfort-sharkfin").Image, want)
	noneWith(t, a.callsOf(func() { a.ok("local_start", "") }), "create ")

	a.s.base.UpdateChannel = ptr("http://updates.example/stack.json")
	if got := a.ok("get_local_stack_updates", ""); !strings.Contains(got, "must be an https:// URL") {
		t.Fatal(got)
	}
}

func TestNetworkCommands(t *testing.T) {
	a := newApp(t)
	const save = `{"config":{"http_proxy":"http://proxy.example:3128","proxy_username":"kaz","proxy_password":"p4ssw0rd"}}`
	if got := a.ok("local_apply_network_config", save); !strings.HasSuffix(got, `"pushed":[]}`) || strings.Contains(got, "p4ssw0rd") {
		t.Fatal(got)
	}
	a.s.background.Wait()
	a.installed()
	a.s.base = a.s.base.Clone()
	a.s.base.Keepers = map[string]stack.KeeperSwitch{"auth-keeper": {Enabled: true}}
	a.o.manifest = a.s.base
	a.start()
	// The page doesn't have the password and keeps it; the running keeper gets the settings.
	n := len(a.uploadsTo("workfort-auth-keeper-network-writer"))
	got := a.ok("local_apply_network_config", `{"config":{"http_proxy":"http://other.example:3128"},"keepCredentials":true}`)
	if !strings.HasSuffix(got, `"pushed":[{"service":"flow","ok":true},{"service":"combine","ok":true}]}`) {
		t.Fatal(got)
	}
	equal(t, a.pushed, []string{
		"http://127.0.0.1:16183/v1/agent-network Bearer token-local", "http://127.0.0.1:16184/api/v1/network Bearer token-local",
	})
	a.s.background.Wait()
	up := a.uploadsTo("workfort-auth-keeper-network-writer")[n:]
	if len(up) != 1 || !strings.Contains(string(up[0].File.Data), "p4ssw0rd@other.example") {
		t.Fatal("the keeper didn't get the new settings")
	}
	if got := a.ok("local_get_network_config", ""); !strings.Contains(got, `"has_credentials":true`) || strings.Contains(got, "p4ssw0rd") {
		t.Fatal(got)
	}
	a.bearer = errors.New("sign in to Local WorkFort first")
	if got := a.ok("local_apply_network_config", `{"config":{}}`); strings.Count(got, `"ok":false,"error":"sign in to Local WorkFort first"`) != 2 {
		t.Fatal(got)
	}
	a.s.background.Wait()
	_, err := a.invoke("local_apply_network_config", `{"config":{"proxy_password":12345}}`)
	fails(t, err)
	if strings.Contains(err.Error(), "12345") {
		t.Fatal("the error shows an argument")
	}
}

func TestWizardAndQuitPolicy(t *testing.T) {
	a := newApp(t)
	equal(t, a.ok("local_wizard_state_get", ""), "null")
	a.ok("local_wizard_state_set", `{"state":{"step":3}}`)
	equal(t, a.ok("local_wizard_state_get", ""), `{"step":3}`)
	a.ok("local_wizard_state_set", `{"state":null}`)
	equal(t, a.ok("local_wizard_state_get", ""), "null")
	_, err := a.invoke("local_wizard_state_set", `{}`)
	fails(t, err)

	a.s.OnExit() // not set up: nothing to do
	a.installed()
	equal(t, a.ok("local_quit_policy_get", ""), `{"stop_on_quit":false}`)
	a.s.OnExit()
	equal(t, a.running("workfort-pylon"), true)
	a.ok("local_quit_policy_set", `{"stopOnQuit":true}`)
	a.s.OnExit()
	equal(t, a.running("workfort-pylon"), false)
}

func TestPreflightCommand(t *testing.T) {
	a := newApp(t)
	// A folder that isn't there yet.
	a.s.opts.Paths.Dir = filepath.Join(t.TempDir(), "a", "b", "local")
	a.s.opts.Connect = func(string) (stack.Engine, error) { return a.engine, nil }
	got := a.ok("local_preflight", `{"engineEndpoint":"tcp://127.0.0.1:1"}`)
	if !strings.Contains(got, `"engines_tried":[{"endpoint":"tcp://127.0.0.1:1","source":"chosen","ok":true}]`) || strings.Contains(got, `"disk_free_bytes":null`) {
		t.Fatal(got)
	}
	equal(t, len(a.names(containers)), 0)
}
