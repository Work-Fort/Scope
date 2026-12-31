// SPDX-License-Identifier: Apache-2.0

package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/browserbridge"
	"github.com/Work-Fort/Scope/go/scope/internal/wire/browserv1"
)

// serve is Scope for one connection: it answers the first request with raw frames.
func serve(t *testing.T, hello browserv1.Message, answer ...[]byte) (address string) {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	go func() {
		conn, err := l.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		_ = browserbridge.WriteMessage(conn, browserbridge.MaxHelloBytes, hello)
		if browserbridge.ReadMessage(conn, browserbridge.MaxRequestBytes, &browserv1.BrowserBridgeRequest{}) != nil {
			return
		}
		for _, b := range answer {
			_, _ = conn.Write(b)
		}
	}()
	return l.Addr().String()
}

func hello() *browserv1.BrowserBridgeHello {
	return &browserv1.BrowserBridgeHello{ProtocolVersion: 1, SessionGeneration: 7, Capabilities: &browserv1.BrowserCapabilities{}, MaxFrameBytes: 1 << 20, MaxScreenshotChunkBytes: 512 << 10}
}

func runCLI(t *testing.T, args ...string) (output, int) {
	t.Helper()
	var stdout, stderr bytes.Buffer
	code := run(t.Context(), args, func(string) string { return "" }, strings.NewReader(""), &stdout, &stderr)
	var out output
	if err := json.Unmarshal(stdout.Bytes(), &out); err != nil {
		t.Fatalf("%v: %q, %q", err, stdout.String(), stderr.String())
	}
	return out, code
}

func frame(t *testing.T, b []byte) []byte {
	t.Helper()
	var f bytes.Buffer
	if err := browserbridge.WriteFrame(&f, b, browserbridge.MaxResponseBytes); err != nil {
		t.Fatal(err)
	}
	return f.Bytes()
}

// The contract vectors say what a client knows about the page after a response.
func TestContractEffects(t *testing.T) {
	dir, err := exec.Command("go", "list", "-m", "-f", "{{.Dir}}", "github.com/Work-Fort/Proto").Output()
	if err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(filepath.Join(strings.TrimSpace(string(dir)), "contract-tests", "scope_browser_bridge_v1.json"))
	if err != nil {
		t.Fatal(err)
	}
	type message struct {
		ID, Type, Effects string
		BinaryHex         string `json:"binary_hex"`
	}
	var v struct {
		Responses     []message
		UnknownValues []message `json:"unknown_values"`
	}
	if err := json.Unmarshal(b, &v); err != nil || len(v.Responses) == 0 || len(v.UnknownValues) == 0 {
		t.Fatal("no vectors:", err)
	}
	for _, c := range append(v.Responses, v.UnknownValues...) {
		if strings.HasSuffix(c.Type, "Request") {
			continue
		}
		t.Run(c.ID, func(t *testing.T) {
			b, err := hex.DecodeString(c.BinaryHex)
			if err != nil {
				t.Fatal(err)
			}
			var r browserv1.BrowserBridgeResponse
			if err := browserv1.Unmarshal(b, &r); err != nil {
				t.Fatal(err)
			}
			h := hello()
			h.SessionGeneration = r.GetSessionGeneration()
			args := []string{"--endpoint", serve(t, h, frame(t, b)), "snapshot"}
			if r.GetScreenshot() != nil {
				args = append(args[:2], "screenshot", "--output", filepath.Join(t.TempDir(), "x"))
			}
			if r.GetApprovedFiles() != nil {
				args[2] = "files"
			}
			if r.GetRequestId() != "" {
				args = append(args, "--request-id", r.GetRequestId())
			}
			out, code := runCLI(t, args...)
			want := c.Effects
			if want == "pending" || r.GetRequestId() == "" {
				want = "unknown" // the stream ends before the answer
			}
			// One run reads every page, and here the stream ends before the next one.
			if r.GetApprovedFiles().GetNextCursor() != "" {
				want = "unknown"
			}
			// A later chunk alone is no picture.
			if k := r.GetScreenshot(); k != nil && k.GetOffset() != 0 {
				want = "unknown"
			}
			if out.Effects != want || (code == exitOK) != out.OK || out.OK != (want == "completed") {
				t.Errorf("%s gives %+v, exit code %d; want %s", &r, out, code, want)
			}
		})
	}
}

func TestBadServer(t *testing.T) {
	refused := func(name string, h *browserv1.BrowserBridgeHello) {
		if out, code := runCLI(t, "--endpoint", serve(t, h), "snapshot"); code != exitLost || out.Error.Code != "NOT_CONNECTED" || out.Effects != "none" {
			t.Errorf("%s: %+v, exit code %d", name, out, code)
		}
	}
	h := hello()
	h.ProtocolVersion = 2
	refused("version", h)
	h = hello()
	h.TargetOrigin = "https://shop.example/cart"
	refused("origin", h)

	lost := func(name string, h *browserv1.BrowserBridgeHello, answer []byte) {
		if out, code := runCLI(t, "--endpoint", serve(t, h, answer), "click", "--ref", "e1", "--request-id", "r"); code != exitLost || out.Effects != "unknown" {
			t.Errorf("%s: %+v, exit code %d", name, out, code)
		}
	}
	lost("no answer", hello(), nil)
	lost("too large", hello(), []byte{0xff, 0xff, 0xff, 0xff})
	ok := func(id string, generation uint64) []byte {
		b, err := browserv1.Marshal(&browserv1.BrowserBridgeResponse{RequestId: id, SessionGeneration: generation, Result: &browserv1.BrowserBridgeResponse_ActionOk{ActionOk: &browserv1.BrowserActionOk{}}})
		if err != nil {
			t.Fatal(err)
		}
		return frame(t, b)
	}
	lost("other request", hello(), ok("other", 7))
	lost("other session", hello(), ok("r", 6))

	// The hello can only lower the limits.
	h = hello()
	h.MaxFrameBytes = 30
	lost("over the lower limit", h, frame(t, make([]byte, 31)))
	if out, code := runCLI(t, "--endpoint", serve(t, h), "type", "--ref", "e1", "--text", strings.Repeat("x", 40)); code != exitUsage || out.Effects != "none" || out.Error.Code != "FRAME_TOO_LARGE" {
		t.Errorf("a request over the lower limit: %+v, exit code %d", out, code)
	}
	h.MaxFrameBytes = 1 << 31
	lost("over the limit of the protocol", h, []byte{0, 0x10, 0, 1})
}
