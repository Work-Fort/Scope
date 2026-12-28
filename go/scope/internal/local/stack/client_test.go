// SPDX-License-Identifier: Apache-2.0

package stack

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// engineAt serves h as an engine on a Unix socket (TCP on Windows).
func engineAt(t *testing.T, h http.HandlerFunc) *Client {
	t.Helper()
	srv := httptest.NewUnstartedServer(h)
	endpoint := "tcp://" + srv.Listener.Addr().String()
	if runtime.GOOS != "windows" {
		dir, err := os.MkdirTemp("", "engine") // t.TempDir can be too long for a socket
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { os.RemoveAll(dir) })
		path := filepath.Join(dir, "docker.sock")
		l, err := net.Listen("unix", path)
		if err != nil {
			t.Fatal(err)
		}
		srv.Listener.Close()
		srv.Listener, endpoint = l, "unix://"+path
	}
	srv.Start()
	c, err := Connect(endpoint)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close(); srv.Close() })
	return c
}

// answers is an engine that says the same to everything, and the last request.
func answers(t *testing.T, status int, body string) (*Client, func() *http.Request) {
	var mu sync.Mutex
	var last *http.Request
	c := engineAt(t, func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		r.Body = io.NopCloser(bytes.NewReader(b))
		mu.Lock()
		last = r
		mu.Unlock()
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	})
	return c, func() *http.Request { mu.Lock(); defer mu.Unlock(); return last }
}

func TestPullReportsAFailureInsideA200(t *testing.T) {
	for _, body := range []string{
		`{"status":"Pulling"}` + "\n" + `{"errorDetail":{"message":"manifest unknown"},"error":"manifest unknown"}` + "\n",
		`{"status":"Pulling"}{"error":"manifest unknown"}`,
	} {
		c, _ := answers(t, 200, body)
		err := c.PullImage(t.Context(), "x/y:v1")
		if err == nil || err.Error() != "pull x/y:v1: manifest unknown" {
			t.Errorf("%s: %v", body, err)
		}
	}
	c, _ := answers(t, 200, `{"status":"Pulling"}{"stat`)
	if err := c.PullImage(t.Context(), "x"); err == nil {
		t.Error("a pull that broke off counts as done")
	}
	c, _ = answers(t, 200, `{"status":"Pulling","progressDetail":{}}`+"\n"+`{"status":"Done"}`+"\n")
	if err := c.PullImage(t.Context(), "x"); err != nil {
		t.Error(err)
	}
}

const tagAndDigest = "docker.io/library/busybox:1.37.0@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028"

// Docker and Podman both take the digest from such a reference and ignore its
// tag, so the reference needs no splitting.
func TestATagWithADigestStaysOneReference(t *testing.T) {
	c, last := answers(t, 200, `{"Id":"sha256:abc"}`)
	if err := c.PullImage(t.Context(), tagAndDigest); err != nil {
		t.Fatal(err)
	}
	if r := last(); r.URL.Path != "/images/create" || r.URL.Query().Get("fromImage") != tagAndDigest || r.URL.Query().Has("tag") {
		t.Error(r.URL)
	}
	id, err := c.ImageID(t.Context(), tagAndDigest)
	if err != nil || id != "sha256:abc" {
		t.Error(id, err)
	}
	if r := last(); r.RequestURI != "/images/"+tagAndDigest+"/json" {
		t.Error(r.RequestURI)
	}
}

func TestListingImagesDoesNotAskForDigests(t *testing.T) {
	c, last := answers(t, 200, `[{"Id":"sha256:1","RepoTags":["x:1"],"RepoDigests":null}]`)
	got, err := c.ListImages(t.Context(), "ghcr.io/x/flow")
	if err != nil || len(got) != 1 || got[0].ID != "sha256:1" || got[0].RepoDigests == nil {
		t.Fatal(got, err)
	}
	q := last().URL.Query()
	if q.Has("digests") || q.Get("filters") != `{"reference":["ghcr.io/x/flow"]}` {
		t.Error(q)
	}
}

func TestAnswersThatCallersTellApart(t *testing.T) {
	ctx := t.Context()
	c, _ := answers(t, 404, `{"message":"no such thing"}`)
	if ok, err := c.ImageExists(ctx, "x"); ok || err != nil {
		t.Error(ok, err)
	}
	if id, err := c.ImageID(ctx, "x"); id != "" || err != nil {
		t.Error(id, err)
	}
	if ok, err := c.NetworkExists(ctx, "x"); ok || err != nil {
		t.Error(ok, err)
	}
	if err := c.RemoveContainer(ctx, "x"); !IsNotFound(err) || err.Error() != "not found: no such thing" {
		t.Error(err)
	}
	c, _ = answers(t, 409, `{"message":"in use"}`)
	if err := c.RemoveImage(ctx, "x"); !IsConflict(err) {
		t.Error(err)
	}
	c, _ = answers(t, 304, "")
	if err := c.StopContainer(ctx, "x"); err != nil {
		t.Error("already stopped:", err)
	}
	if err := c.StartContainer(ctx, "x"); err != nil {
		t.Error("already started:", err)
	}
	c, _ = answers(t, 500, `{"message":"port is already allocated"}`)
	err := c.StartContainer(ctx, "x")
	if _, ok := err.(*EngineError); !ok || !strings.Contains(err.Error(), "500: port is already allocated") {
		t.Errorf("%T %v", err, err)
	}
	if ok, err := c.ImageExists(ctx, "x"); ok || err == nil {
		t.Error("a broken engine looks like a missing image")
	}
}

func TestStopAndRemoveOptions(t *testing.T) {
	c, last := answers(t, 204, "")
	if err := c.StopContainer(t.Context(), "a"); err != nil || last().RequestURI != "/containers/a/stop?t=20" {
		t.Error(last().RequestURI, err)
	}
	if err := c.RemoveContainer(t.Context(), "a"); err != nil || last().Method != "DELETE" || last().RequestURI != "/containers/a?force=true" {
		t.Error(last().RequestURI, err)
	}
}

func TestWait(t *testing.T) {
	for body, want := range map[string]int64{
		`{"StatusCode":0,"Error":null}`:                    0,
		`{"StatusCode":137}`:                               137,
		`{"StatusCode":3,"Error":{"Message":"it failed"}}`: 3,
		`{}`: -1, ``: -1,
		`{"StatusCode":0,"Error":{"Message":"no such container"}}`: -1,
	} {
		c, _ := answers(t, 200, body)
		got, err := c.WaitContainer(t.Context(), "x")
		if (err != nil) != (want < 0) || err == nil && got != want {
			t.Errorf("%s: %d %v", body, got, err)
		}
	}
}

func TestWaitOutlivesTheAnswerTimeoutAndEndsWithItsContext(t *testing.T) {
	arrived := make(chan struct{}, 1)
	c := engineAt(t, func(w http.ResponseWriter, r *http.Request) {
		arrived <- struct{}{}
		<-r.Context().Done()
	})
	c.timeout = time.Millisecond
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() { _, err := c.WaitContainer(ctx, "x"); done <- err }()
	<-arrived
	select {
	case err := <-done:
		t.Fatal("gave up early:", err)
	case <-time.After(30 * time.Millisecond):
	}
	cancel()
	if err := <-done; err == nil {
		t.Error("no error after a cancel")
	}
	if _, err := c.NetworkExists(t.Context(), "x"); err == nil || !strings.Contains(err.Error(), "did not answer within") {
		t.Error(err)
	}
}

func TestLogsAreUnframed(t *testing.T) {
	frame := func(stream byte, s string) string {
		h := make([]byte, 8)
		h[0] = stream
		binary.BigEndian.PutUint32(h[4:], uint32(len(s)))
		return string(h) + s
	}
	c, last := answers(t, 200, frame(1, "out\n")+frame(2, "err \xff\n")+frame(1, "")+frame(1, "last\n"))
	got, err := c.Logs(t.Context(), "x", 50)
	if err != nil || got != "out\nerr \uFFFD\nlast\n" {
		t.Errorf("%q %v", got, err)
	}
	if q := last().URL.Query(); q.Get("tail") != "50" || q.Get("stdout") != "true" || q.Get("stderr") != "true" {
		t.Error(q)
	}
	c, _ = answers(t, 200, "from a terminal\r\n")
	if got, _ := c.Logs(t.Context(), "x", 1); got != "from a terminal\r\n" {
		t.Errorf("%q", got)
	}
	// A length beyond the data takes what there is.
	if got := unframe([]byte("\x01\x00\x00\x00\xff\xff\xff\xffhi")); got != "hi" {
		t.Errorf("%q", got)
	}
}

func TestInfo(t *testing.T) {
	version := `{"Version":"5.4","ApiVersion":"1.41","Os":"linux","Arch":"x86_64","Components":[{"Name":"Podman Engine"}]}`
	c := engineAt(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/version" {
			_, _ = io.WriteString(w, version)
		} else {
			_, _ = io.WriteString(w, `{"MemTotal":1024,"NCPU":4,"OSType":"linux","Architecture":"aarch64"}`)
		}
	})
	got, err := c.Info(t.Context())
	want := EngineInfo{"podman", "5.4", "1.41", "linux", "amd64", 1024, 4}
	if err != nil || got != want {
		t.Error(got, err)
	}
	version = `{"Version":"27"}`
	if got, _ := c.Info(t.Context()); got.Flavor != "docker" || got.Arch != "arm64" || got.OS != "linux" {
		t.Error(got)
	}
}

func TestListContainers(t *testing.T) {
	c, last := answers(t, 200, `[{"Names":["/workfort-hive"],"Image":"i","ImageID":"sha256:1","State":"running","Status":"Up","Labels":null}]`)
	got, err := c.ListContainers(t.Context(), LabelLocal, "1")
	want := []ContainerSummary{{Name: "workfort-hive", Image: "i", State: "running", Status: "Up", Labels: map[string]string{}, ImageID: "sha256:1"}}
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Error(got, err)
	}
	if q := last().URL.Query(); q.Get("all") != "true" || q.Get("filters") != `{"label":["dev.workfort.local=1"]}` {
		t.Error(q)
	}
}

// volumeEngine looks volumes up as Podman does: by the exact name, or else by a
// prefix that only one volume has.
func volumeEngine(t *testing.T, volumes ...string) (*Client, func() []string) {
	var mu sync.Mutex
	c := engineAt(t, func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		asked := filepath.Base(r.URL.Path)
		at := slices.Index(volumes, asked)
		if at < 0 {
			for i, v := range volumes {
				if strings.HasPrefix(v, asked) {
					if at >= 0 {
						at = -1
						break
					}
					at = i
				}
			}
		}
		switch {
		case at < 0:
			http.Error(w, `{"message":"no such volume"}`, 404)
		case r.Method == "DELETE":
			volumes = slices.Delete(volumes, at, at+1)
			w.WriteHeader(204)
		default:
			_ = json.NewEncoder(w).Encode(map[string]string{"Name": volumes[at]})
		}
	})
	return c, func() []string { mu.Lock(); defer mu.Unlock(); return slices.Clone(volumes) }
}

func TestVolumesAreRemovedOnlyByTheirExactName(t *testing.T) {
	const name, longer = "workfort-app-notes-data", "workfort-app-notes-data-x"
	c, left := volumeEngine(t, longer)
	if ok, err := c.VolumeExists(t.Context(), name); ok || err != nil {
		t.Error(ok, err)
	}
	if err := c.RemoveVolume(t.Context(), name); !IsNotFound(err) {
		t.Error(err)
	}
	if !slices.Equal(left(), []string{longer}) {
		t.Error(left())
	}
	c, left = volumeEngine(t, name, longer)
	if err := c.RemoveVolume(t.Context(), name); err != nil || !slices.Equal(left(), []string{longer}) {
		t.Error(left(), err)
	}
}

func TestFilesGoInAndOutAsTar(t *testing.T) {
	var archive []byte
	var query string
	c := engineAt(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "PUT" {
			query = r.URL.RawQuery
			archive, _ = io.ReadAll(r.Body)
			return
		}
		_, _ = w.Write(archive)
	})
	f := UploadFile{Name: "proxy.env", Data: []byte("HTTPS_PROXY=http://p:3128\n"), Mode: 0o400, UID: 1000, GID: 1000}
	if err := c.UploadFiles(t.Context(), "keeper", "/state", []UploadFile{f}); err != nil {
		t.Fatal(err)
	}
	if query != "path=%2Fstate" { // no copyUIDGID
		t.Error(query)
	}
	h, err := tar.NewReader(bytes.NewReader(archive)).Next()
	if err != nil || h.Uid != 1000 || h.Gid != 1000 || h.Mode != 0o400 || h.Name != "proxy.env" {
		t.Error(h, err)
	}
	got, err := c.ReadFile(t.Context(), "keeper", "/state/proxy.env")
	if err != nil || !bytes.Equal(got, f.Data) {
		t.Errorf("%q %v", got, err)
	}
	archive, _ = tarOf(nil)
	if _, err := c.ReadFile(t.Context(), "keeper", "/state"); !IsNotFound(err) {
		t.Error(err)
	}
}

func TestCreateBody(t *testing.T) {
	spec := NewContainerSpec("workfort-pylon", "img")
	spec.Env = []EnvVar{{"A", "b=c"}}
	spec.Ports = []PortPublish{{17000, "127.0.0.1", 16189}, {17000, "::1", 16189}}
	spec.Mounts = []Mount{
		VolumeMount("data", "/data", false),
		SharedBindMount("/home/me/share", "/run/share", false),
		SharedBindMount("/home/me/ro", "/run/ro", true),
		BindMount("/run/e.sock", "/e.sock", true),
	}
	spec.Network = NetworkAttach{"workfort-local", []string{"pylon"}}
	spec.CapDrop = []string{"NET_RAW"}
	spec.RestartPolicy = "unless-stopped"
	c, last := answers(t, 201, `{"Id":"1"}`)
	if err := c.CreateContainer(t.Context(), &spec); err != nil {
		t.Fatal(err)
	}
	if last().RequestURI != "/containers/create?name=workfort-pylon" {
		t.Error(last().RequestURI)
	}
	got, _ := io.ReadAll(last().Body)
	want := `{"Image":"img","Env":["A=b=c"],"Labels":{},"ExposedPorts":{"17000/tcp":{}},"HostConfig":{` +
		`"Mounts":[{"Target":"/data","Source":"data","Type":"volume","ReadOnly":false},{"Target":"/e.sock","Source":"/run/e.sock","Type":"bind","ReadOnly":true}],` +
		`"Binds":["/home/me/share:/run/share:z","/home/me/ro:/run/ro:ro,z"],` +
		`"PortBindings":{"17000/tcp":[{"HostIp":"127.0.0.1","HostPort":"16189"},{"HostIp":"::1","HostPort":"16189"}]},` +
		`"NetworkMode":"workfort-local","CapDrop":["NET_RAW"],"RestartPolicy":{"Name":"unless-stopped"}},` +
		`"NetworkingConfig":{"EndpointsConfig":{"workfort-local":{"Aliases":["pylon"]}}}}`
	if string(got) != want {
		t.Errorf("got  %s\nwant %s", got, want)
	}
}

func TestConnect(t *testing.T) {
	for _, bad := range []string{"", "unix://", "https://h:1", "ssh://h", "tcp://"} {
		if _, err := Connect(bad); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
	if _, err := Connect("npipe:////./pipe/docker_engine"); (err == nil) != (runtime.GOOS == "windows") {
		t.Error(err)
	}
	c, err := Connect("unix://" + filepath.Join(t.TempDir(), "none.sock"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c.Info(t.Context()); err == nil || !strings.Contains(err.Error(), "cannot reach the container engine") {
		t.Error(err)
	}
}

// What an app install and uninstall do, on a real engine. It only touches what
// it creates.
func TestRealEngine(t *testing.T) {
	endpoint := os.Getenv("WORKFORT_TEST_ENGINE")
	if endpoint == "" {
		t.Skip("set WORKFORT_TEST_ENGINE to the endpoint of an engine")
	}
	c, err := Connect(endpoint)
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	was, err := c.ImageExists(ctx, tagAndDigest)
	if err != nil {
		t.Fatal(err)
	}
	if err := c.PullImage(ctx, tagAndDigest); err != nil {
		t.Fatal(err)
	}
	name := "workfort-test-" + time.Now().Format("20060102150405.000000000")
	spec := NewContainerSpec(name, tagAndDigest)
	spec.Cmd = []string{"sh", "-c", "echo hello; exit 3"}
	spec.Labels["workfort.test"] = name
	if err := c.CreateContainer(ctx, &spec); err != nil {
		t.Fatal(err)
	}
	if err := c.StartContainer(ctx, name); err != nil {
		t.Error(err)
	}
	if code, err := c.WaitContainer(ctx, name); err != nil || code != 3 {
		t.Error(code, err)
	}
	if log, err := c.Logs(ctx, name, 10); err != nil || log != "hello\n" {
		t.Errorf("%q %v", log, err)
	}
	if err := c.RemoveContainer(ctx, name); err != nil {
		t.Error(err)
	}
	if !was {
		if err := c.RemoveImage(ctx, tagAndDigest); err != nil {
			t.Error(err)
		}
	}
}
