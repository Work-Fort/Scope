package frontend

import (
	"io/fs"
	"net/http"
	"strings"

	commonv1 "github.com/Work-Fort/Proto/gen/go/workfort/common/v1"
	"github.com/Work-Fort/Proto/wire"
	"google.golang.org/protobuf/proto"
)

// Manifest describes the frontend module for service-discovery purposes.
//
// On the wire it is sent as a workfort.common.v1.ServiceManifest in
// snake_case ProtoJSON (see [Manifest.Proto]).
type Manifest struct {
	Name    string   `json:"name"`
	Label   string   `json:"label"`
	Route   string   `json:"route"`
	WSPaths []string `json:"ws_paths,omitempty"`
	// NotificationSounds maps a sound key (`^[a-z0-9_-]{1,32}$`, at most 8)
	// to a service-relative `/ui/...` path of a 16-bit PCM mono .wav
	// (<= 256 KiB, <= 3 s). Scope plays it for notifications whose `sound`
	// (or urgency fallback: "urgent" / "default") names the key; hosts
	// validate both and fall back to the system sound.
	NotificationSounds map[string]string `json:"notification_sounds,omitempty"`
}

// Proto returns m as a workfort.common.v1.ServiceManifest carrying the given
// health status ("ok" or "unavailable"; empty leaves status unset).
func (m Manifest) Proto(status string) *commonv1.ServiceManifest {
	pm := &commonv1.ServiceManifest{
		Name:    m.Name,
		Label:   m.Label,
		Route:   m.Route,
		WsPaths: append([]string(nil), m.WSPaths...),
	}
	if len(m.NotificationSounds) > 0 {
		pm.NotificationSounds = make(map[string]string, len(m.NotificationSounds))
		for k, v := range m.NotificationSounds {
			pm.NotificationSounds[k] = v
		}
	}
	if status != "" {
		pm.Status = proto.String(status)
	}
	return pm
}

// ManifestFromProto converts a workfort.common.v1.ServiceManifest back into
// a Manifest. Fields Manifest does not carry are dropped.
func ManifestFromProto(pm *commonv1.ServiceManifest) Manifest {
	m := Manifest{
		Name:  pm.GetName(),
		Label: pm.GetLabel(),
		Route: pm.GetRoute(),
	}
	if ws := pm.GetWsPaths(); len(ws) > 0 {
		m.WSPaths = append([]string(nil), ws...)
	}
	if sounds := pm.GetNotificationSounds(); len(sounds) > 0 {
		m.NotificationSounds = make(map[string]string, len(sounds))
		for k, v := range sounds {
			m.NotificationSounds[k] = v
		}
	}
	return m
}

// healthBody encodes the /ui/health body: a ServiceManifest in snake_case
// ProtoJSON, newline-terminated.
func healthBody(m Manifest, status string) []byte {
	b, err := wire.Marshal(m.Proto(status))
	if err != nil {
		// Marshalling plain strings cannot fail; keep the probe answering.
		b = []byte(`{"status":"` + status + `"}`)
	}
	return append(b, '\n')
}

// Handler returns an http.Handler that serves an embedded Vite build
// as a Module Federation remote.
//
// Routes registered under /ui/:
//
//	/ui/health           — 200 if remoteEntry.js exists, 503 if not
//	/ui/assets/*         — immutable content-hashed chunks (1yr cache)
//	/ui/remoteEntry.js   — federation entry point (no-cache)
//	/ui/*                — everything else (no-cache)
//
// The fsys must be rooted at the Vite build output directory
// (e.g., the result of fs.Sub(embedFS, "web/dist")).
func Handler(fsys fs.FS, m Manifest) http.Handler {
	hasRemoteEntry := fileExists(fsys, "remoteEntry.js")
	fileServer := http.StripPrefix("/ui/", http.FileServer(http.FS(fsys)))

	mux := http.NewServeMux()

	okBody := healthBody(m, "ok")
	unavailableBody := healthBody(m, "unavailable")

	mux.HandleFunc("GET /ui/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if hasRemoteEntry {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(okBody)
		} else {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write(unavailableBody)
		}
	})

	mux.HandleFunc("/ui/", func(w http.ResponseWriter, r *http.Request) {
		// Set cache headers based on path pattern BEFORE calling the file server.
		// http.FileServer does not set or overwrite Cache-Control on success.
		// On error (404, 416), Go 1.23+ strips Cache-Control, which is correct —
		// we don't want to cache error responses.
		path := strings.TrimPrefix(r.URL.Path, "/ui/")
		if strings.HasPrefix(path, "assets/") {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		} else {
			w.Header().Set("Cache-Control", "no-cache")
		}

		fileServer.ServeHTTP(w, r)
	})

	return mux
}

func fileExists(fsys fs.FS, name string) bool {
	f, err := fsys.Open(name)
	if err != nil {
		return false
	}
	f.Close()
	return true
}
