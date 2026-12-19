package frontend_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
	"testing/fstest"

	commonv1 "github.com/Work-Fort/Proto/gen/go/workfort/common/v1"
	"github.com/Work-Fort/Proto/wire"
	"google.golang.org/protobuf/proto"

	"github.com/Work-Fort/Scope/go/frontend"
)

func TestHealthProbe_OK(t *testing.T) {
	fsys := fstest.MapFS{
		"remoteEntry.js": &fstest.MapFile{Data: []byte("// entry")},
	}

	handler := frontend.Handler(fsys, frontend.Manifest{})
	req := httptest.NewRequest(http.MethodGet, "/ui/health", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}

	ct := rec.Header().Get("Content-Type")
	if ct != "application/json" {
		t.Fatalf("expected application/json, got %s", ct)
	}

	body := rec.Body.String()
	// snake_case ProtoJSON omits empty strings, so an empty manifest
	// carries only its status.
	if body != `{"status":"ok"}`+"\n" {
		t.Fatalf("unexpected body: %q", body)
	}
}

func TestHealthProbe_Unavailable(t *testing.T) {
	fsys := fstest.MapFS{
		"other.js": &fstest.MapFile{Data: []byte("// other")},
	}

	handler := frontend.Handler(fsys, frontend.Manifest{})
	req := httptest.NewRequest(http.MethodGet, "/ui/health", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503, got %d", rec.Code)
	}

	body := rec.Body.String()
	if body != `{"status":"unavailable"}`+"\n" {
		t.Fatalf("unexpected body: %q", body)
	}
}

func TestCacheHeaders_Assets(t *testing.T) {
	fsys := fstest.MapFS{
		"remoteEntry.js":      &fstest.MapFile{Data: []byte("// entry")},
		"assets/chunk-abc.js": &fstest.MapFile{Data: []byte("// chunk")},
	}

	handler := frontend.Handler(fsys, frontend.Manifest{})
	req := httptest.NewRequest(http.MethodGet, "/ui/assets/chunk-abc.js", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}

	cc := rec.Header().Get("Cache-Control")
	expected := "public, max-age=31536000, immutable"
	if cc != expected {
		t.Fatalf("expected Cache-Control %q, got %q", expected, cc)
	}
}

func TestCacheHeaders_RemoteEntry(t *testing.T) {
	fsys := fstest.MapFS{
		"remoteEntry.js": &fstest.MapFile{Data: []byte("// entry")},
	}

	handler := frontend.Handler(fsys, frontend.Manifest{})
	req := httptest.NewRequest(http.MethodGet, "/ui/remoteEntry.js", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}

	cc := rec.Header().Get("Cache-Control")
	if cc != "no-cache" {
		t.Fatalf("expected Cache-Control no-cache, got %q", cc)
	}
}

func TestCacheHeaders_OtherFiles(t *testing.T) {
	fsys := fstest.MapFS{
		"remoteEntry.js": &fstest.MapFile{Data: []byte("// entry")},
		"manifest.json":  &fstest.MapFile{Data: []byte(`{}`)},
	}

	handler := frontend.Handler(fsys, frontend.Manifest{})
	req := httptest.NewRequest(http.MethodGet, "/ui/manifest.json", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}

	cc := rec.Header().Get("Cache-Control")
	if cc != "no-cache" {
		t.Fatalf("expected Cache-Control no-cache, got %q", cc)
	}
}

func TestFileNotFound(t *testing.T) {
	fsys := fstest.MapFS{
		"remoteEntry.js": &fstest.MapFile{Data: []byte("// entry")},
	}

	handler := frontend.Handler(fsys, frontend.Manifest{})
	req := httptest.NewRequest(http.MethodGet, "/ui/nonexistent.js", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404, got %d", rec.Code)
	}

	cc := rec.Header().Get("Cache-Control")
	if cc != "" {
		t.Fatalf("expected no Cache-Control on 404, got %q", cc)
	}
}

func TestHealthProbe_WithManifest(t *testing.T) {
	fsys := fstest.MapFS{
		"remoteEntry.js": &fstest.MapFile{Data: []byte("// entry")},
	}

	m := frontend.Manifest{
		Name:    "chat",
		Label:   "Chat",
		Route:   "/chat",
		WSPaths: []string{"/ws/chat"},
	}

	handler := frontend.Handler(fsys, m)
	req := httptest.NewRequest(http.MethodGet, "/ui/health", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}

	var resp struct {
		Status  string   `json:"status"`
		Name    string   `json:"name"`
		Label   string   `json:"label"`
		Route   string   `json:"route"`
		WSPaths []string `json:"ws_paths"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
		t.Fatalf("failed to decode response: %v", err)
	}

	if resp.Status != "ok" {
		t.Fatalf("expected status ok, got %q", resp.Status)
	}
	if resp.Name != "chat" {
		t.Fatalf("expected name chat, got %q", resp.Name)
	}
	if resp.Label != "Chat" {
		t.Fatalf("expected label Chat, got %q", resp.Label)
	}
	if resp.Route != "/chat" {
		t.Fatalf("expected route /chat, got %q", resp.Route)
	}
	if len(resp.WSPaths) != 1 || resp.WSPaths[0] != "/ws/chat" {
		t.Fatalf("expected ws_paths [/ws/chat], got %v", resp.WSPaths)
	}
}

func TestHealthProbe_Unavailable_IncludesManifest(t *testing.T) {
	fsys := fstest.MapFS{
		"other.js": &fstest.MapFile{Data: []byte("// other")},
	}

	m := frontend.Manifest{
		Name:  "chat",
		Label: "Chat",
		Route: "/chat",
	}

	handler := frontend.Handler(fsys, m)
	req := httptest.NewRequest(http.MethodGet, "/ui/health", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503, got %d", rec.Code)
	}

	var resp struct {
		Status string `json:"status"`
		Name   string `json:"name"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
		t.Fatalf("failed to decode response: %v", err)
	}

	if resp.Status != "unavailable" {
		t.Fatalf("expected status unavailable, got %q", resp.Status)
	}
	if resp.Name != "chat" {
		t.Fatalf("expected name chat, got %q", resp.Name)
	}
}

func healthBody(t *testing.T, fsys fstest.MapFS, m frontend.Manifest) string {
	t.Helper()
	rec := httptest.NewRecorder()
	frontend.Handler(fsys, m).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ui/health", nil))
	return rec.Body.String()
}

// The health body is exactly wire.Marshal(ServiceManifest) plus a newline.
func TestHealthProbe_WireMatchesServiceManifest(t *testing.T) {
	fsys := fstest.MapFS{"remoteEntry.js": &fstest.MapFile{Data: []byte("// entry")}}
	m := frontend.Manifest{Name: "chat", Label: "Chat", Route: "/chat", WSPaths: []string{"/ws/chat", "/ws/presence"}}

	want, err := wire.Marshal(&commonv1.ServiceManifest{
		Name:    "chat",
		Label:   "Chat",
		Route:   "/chat",
		WsPaths: []string{"/ws/chat", "/ws/presence"},
		Status:  proto.String("ok"),
	})
	if err != nil {
		t.Fatal(err)
	}
	got := healthBody(t, fsys, m)
	if got != string(want)+"\n" {
		t.Fatalf("body = %q, want %q", got, string(want)+"\n")
	}
	if got != `{"name":"chat","label":"Chat","route":"/chat","ws_paths":["/ws/chat","/ws/presence"],"status":"ok"}`+"\n" {
		t.Fatalf("unexpected wire body: %q", got)
	}
}

// Decoding the body as a ServiceManifest and back gives the same Manifest.
func TestHealthProbe_WireRoundTrip(t *testing.T) {
	fsys := fstest.MapFS{"remoteEntry.js": &fstest.MapFile{Data: []byte("// entry")}}
	cases := []frontend.Manifest{
		{},
		{Name: "chat", Label: "Chat", Route: "/chat"},
		{Name: "chat", Label: "Chat", Route: "/chat", WSPaths: []string{"/ws/chat"}},
		{Name: "chat", Label: "Chat", Route: "/chat", NotificationSounds: map[string]string{
			"default": "/ui/sounds/default.wav",
			"urgent":  "/ui/sounds/urgent.wav",
		}},
	}
	for _, m := range cases {
		body := healthBody(t, fsys, m)
		var pm commonv1.ServiceManifest
		if err := wire.Unmarshal([]byte(body), &pm); err != nil {
			t.Fatalf("unmarshal %q: %v", body, err)
		}
		if pm.GetStatus() != "ok" {
			t.Fatalf("status = %q, want ok", pm.GetStatus())
		}
		if got := frontend.ManifestFromProto(&pm); !reflect.DeepEqual(got, m) {
			t.Fatalf("round trip = %#v, want %#v", got, m)
		}
		// Re-encoding the decoded manifest is byte-identical.
		again, err := wire.Marshal(&pm)
		if err != nil {
			t.Fatal(err)
		}
		if string(again)+"\n" != body {
			t.Fatalf("re-encoded %q, want %q", again, body)
		}
	}
}

// Legacy encoding/json consumers still read the same values.
func TestHealthProbe_LegacyDecoderCompatible(t *testing.T) {
	fsys := fstest.MapFS{"remoteEntry.js": &fstest.MapFile{Data: []byte("// entry")}}
	m := frontend.Manifest{Name: "chat", Label: "Chat", Route: "/chat", WSPaths: []string{"/ws/chat"}}

	var legacy struct {
		Status string `json:"status"`
		frontend.Manifest
	}
	if err := json.Unmarshal([]byte(healthBody(t, fsys, m)), &legacy); err != nil {
		t.Fatal(err)
	}
	if legacy.Status != "ok" || !reflect.DeepEqual(legacy.Manifest, m) {
		t.Fatalf("legacy decode = %#v", legacy)
	}
}

// Notification sounds are sent as workfort.common.v1.ServiceManifest.notification_sounds.
func TestHealthProbe_NotificationSounds(t *testing.T) {
	fsys := fstest.MapFS{"remoteEntry.js": &fstest.MapFile{Data: []byte("// entry")}}
	m := frontend.Manifest{Name: "chat", NotificationSounds: map[string]string{"mention": "/ui/sounds/mention.wav"}}
	got := healthBody(t, fsys, m)
	want := `{"name":"chat","status":"ok","notification_sounds":{"mention":"/ui/sounds/mention.wav"}}` + "\n"
	if got != want {
		t.Fatalf("body = %q, want %q", got, want)
	}
	// The proto copy does not alias the caller's map.
	pm := m.Proto("")
	pm.NotificationSounds["x"] = "/ui/x.wav"
	if _, ok := m.NotificationSounds["x"]; ok {
		t.Fatal("Proto aliased NotificationSounds")
	}
}
