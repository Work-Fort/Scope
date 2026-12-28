// SPDX-License-Identifier: Apache-2.0

package stack

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const (
	// apiTimeout is how long the engine may take to answer; what it streams
	// afterwards (a pull) may take as long as it needs.
	apiTimeout = 120 * time.Second
	stopGrace  = 20 // seconds before the engine kills a container
	// maxAnswer and maxFile keep a broken engine from filling the memory.
	maxAnswer = 64 << 20
	maxFile   = 64 << 20
)

// Client is an Engine over the Docker Engine API. Podman serves the same API on
// its compatible socket, so this covers Docker Desktop, OrbStack, Colima, Podman
// Desktop and native Linux engines.
//
// Paths have no API version: each engine then answers with its own, so neither an
// old nor a new one refuses us.
type Client struct {
	base string
	http *http.Client
	// timeout is apiTimeout but in tests.
	timeout time.Duration
}

var _ Engine = (*Client)(nil)

// Connect returns the engine at endpoint: `unix:///path`,
// `npipe:////./pipe/name`, or `tcp://host:port` / `http://host:port`. It does not
// call the engine yet; Info does. Close it when it isn't needed any more.
func Connect(endpoint string) (*Client, error) {
	// No Proxy: the company proxy must not see the engine's API.
	tr := &http.Transport{MaxIdleConns: 4, IdleConnTimeout: 90 * time.Second, DisableCompression: true}
	base := "http://localhost"
	var dialer net.Dialer
	switch scheme, rest, found := strings.Cut(endpoint, "://"); {
	case found && (scheme == "tcp" || scheme == "http"):
		u, err := url.Parse("http://" + strings.TrimRight(rest, "/"))
		if err != nil || u.Host == "" || u.User != nil {
			return nil, Failed("the engine address is not tcp://host:port")
		}
		base = u.String()
		tr.DialContext = dialer.DialContext
	case found && scheme == "npipe":
		if err := pipeSupported(); err != nil {
			return nil, err
		}
		pipe := strings.ReplaceAll(rest, "/", `\`)
		tr.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) { return dialPipe(ctx, pipe) }
	case found && scheme != "unix":
		return nil, Failed("unsupported engine endpoint " + endpoint)
	default:
		path := strings.TrimPrefix(endpoint, "unix://")
		if path == "" {
			return nil, Failed("the engine endpoint has no socket path")
		}
		tr.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dialer.DialContext(ctx, "unix", path)
		}
	}
	return &Client{base: base, timeout: apiTimeout, http: &http.Client{
		Transport:     tr,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}, nil
}

// Close drops idle connections.
func (c *Client) Close() { c.http.CloseIdleConnections() }

// stream is the body of a successful answer. Close it.
type stream struct {
	io.Reader
	close func()
}

func (s *stream) Close() { s.close() }

// send does one request. The engine has c.timeout to start its answer, and
// follow lets the body take longer.
func (c *Client) send(ctx context.Context, method, path string, q url.Values, contentType string, body []byte, follow bool) (*stream, error) {
	ctx, cancel := context.WithCancelCause(ctx)
	timer := time.AfterFunc(c.timeout, func() {
		cancel(fmt.Errorf("it did not answer within %s", c.timeout))
	})
	stop := func() { timer.Stop(); cancel(nil) }
	u := c.base + (&url.URL{Path: path, RawQuery: q.Encode()}).String()
	req, err := http.NewRequestWithContext(ctx, method, u, bytes.NewReader(body))
	if err != nil {
		stop()
		return nil, Failed(withoutURL(err).Error())
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		if why := context.Cause(ctx); why != nil {
			err = why
		}
		stop()
		return nil, Failed(fmt.Sprintf("cannot reach the container engine: %v", withoutURL(err)))
	}
	if follow {
		timer.Stop()
	}
	s := &stream{Reader: causeReader{ctx, resp.Body}, close: func() { stop(); resp.Body.Close() }}
	if resp.StatusCode >= 200 && resp.StatusCode <= 299 {
		return s, nil
	}
	defer s.Close()
	return nil, statusError(resp.StatusCode, s)
}

// causeReader says why a read stopped instead of "context canceled".
type causeReader struct {
	ctx context.Context
	r   io.Reader
}

func (r causeReader) Read(p []byte) (int, error) {
	n, err := r.r.Read(p)
	if err != nil && err != io.EOF {
		if why := context.Cause(r.ctx); why != nil {
			err = why
		}
	}
	return n, err
}

type httpStatus struct {
	code    int
	message string
}

func (e *httpStatus) Error() string {
	return fmt.Sprintf("the container engine answered %d: %s", e.code, e.message)
}

func statusError(code int, body io.Reader) error {
	b, _ := io.ReadAll(io.LimitReader(body, 64<<10))
	var answer struct {
		Message string `json:"message"`
	}
	msg := strings.TrimSpace(string(b))
	if json.Unmarshal(b, &answer) == nil && answer.Message != "" {
		msg = answer.Message
	}
	switch code {
	case http.StatusNotFound:
		return NotFound(msg)
	case http.StatusConflict:
		return Conflict(msg)
	}
	return &httpStatus{code, msg}
}

// failed makes every other error an *EngineError.
func failed(err error) error {
	var e *EngineError
	if err == nil || errors.As(err, &e) {
		return err
	}
	return Failed(err.Error())
}

func isStatus(err error, code int) bool {
	var s *httpStatus
	return errors.As(err, &s) && s.code == code
}

// call sends in as JSON (unless nil) and reads the answer into out (unless nil).
func (c *Client) call(ctx context.Context, method, path string, q url.Values, in, out any) error {
	var body []byte
	contentType := ""
	if in != nil {
		var err error
		if body, err = json.Marshal(in); err != nil {
			return Failed(err.Error())
		}
		contentType = "application/json"
	}
	s, err := c.send(ctx, method, path, q, contentType, body, false)
	if err != nil {
		return err
	}
	defer s.Close()
	b, err := io.ReadAll(io.LimitReader(s, maxAnswer))
	if err != nil {
		return Failed(fmt.Sprintf("the container engine's answer broke off: %v", err))
	}
	if out == nil {
		return nil
	}
	if err := json.Unmarshal(b, out); err != nil {
		return Failed(fmt.Sprintf("unexpected answer from the container engine: %v", err))
	}
	return nil
}

func (c *Client) get(ctx context.Context, path string, q url.Values, out any) error {
	return failed(c.call(ctx, http.MethodGet, path, q, nil, out))
}

func (c *Client) post(ctx context.Context, path string, q url.Values, in any) error {
	return failed(c.call(ctx, http.MethodPost, path, q, in, nil))
}

func (c *Client) delete(ctx context.Context, path string, q url.Values) error {
	return failed(c.call(ctx, http.MethodDelete, path, q, nil, nil))
}

// exists turns "not found" into false.
func exists(err error) (bool, error) {
	if IsNotFound(err) {
		return false, nil
	}
	return err == nil, err
}

func filters(name, value string) url.Values {
	b, _ := json.Marshal(map[string][]string{name: {value}}) // strings always marshal
	return url.Values{"filters": {string(b)}}
}

// NormalizeArch: Docker and Podman report either `x86_64` or `amd64`.
func NormalizeArch(arch string) string {
	switch arch {
	case "x86_64":
		return "amd64"
	case "aarch64":
		return "arm64"
	}
	return arch
}

func (c *Client) Info(ctx context.Context) (EngineInfo, error) {
	var v struct {
		Version, APIVersion, Os, Arch string
		Components                    []struct{ Name string }
	}
	var i struct {
		OSType, Architecture string
		MemTotal, NCPU       int64
	}
	if err := c.get(ctx, "/version", nil, &v); err != nil {
		return EngineInfo{}, err
	}
	if err := c.get(ctx, "/info", nil, &i); err != nil {
		return EngineInfo{}, err
	}
	info := EngineInfo{
		Flavor: "docker", Version: v.Version, APIVersion: v.APIVersion, OS: v.Os, Arch: v.Arch,
		MemTotal: uint64(max(i.MemTotal, 0)), CPUs: uint32(max(i.NCPU, 0)),
	}
	for _, comp := range v.Components {
		if strings.Contains(strings.ToLower(comp.Name), "podman") {
			info.Flavor = "podman"
		}
	}
	if info.OS == "" {
		info.OS = i.OSType
	}
	if info.Arch == "" {
		info.Arch = i.Architecture
	}
	info.Arch = NormalizeArch(info.Arch)
	return info, nil
}

// PullImage reads the progress to its end: the engine answers 200 first and
// reports a failed pull in there.
func (c *Client) PullImage(ctx context.Context, image string) error {
	s, err := c.send(ctx, http.MethodPost, "/images/create", url.Values{"fromImage": {image}}, "", nil, true)
	if err != nil {
		return failed(err)
	}
	defer s.Close()
	for dec := json.NewDecoder(s); ; {
		var p struct {
			Error       string `json:"error"`
			ErrorDetail struct {
				Message string `json:"message"`
			} `json:"errorDetail"`
		}
		if err := dec.Decode(&p); err == io.EOF {
			return nil
		} else if err != nil {
			return Failed(fmt.Sprintf("pull %s: the engine's answer broke off: %v", image, err))
		}
		if p.ErrorDetail.Message != "" {
			p.Error = p.ErrorDetail.Message
		}
		if p.Error != "" {
			return Failed(fmt.Sprintf("pull %s: %s", image, p.Error))
		}
	}
}

func (c *Client) ImageExists(ctx context.Context, image string) (bool, error) {
	return exists(c.get(ctx, "/images/"+image+"/json", nil, nil))
}

func (c *Client) ImageID(ctx context.Context, image string) (string, error) {
	var i struct{ ID string }
	_, err := exists(c.get(ctx, "/images/"+image+"/json", nil, &i))
	return i.ID, err
}

func (c *Client) ListImages(ctx context.Context, reference string) ([]ImageSummary, error) {
	// Not `digests=true`: Podman answers that with an empty body, and both
	// engines list the digests without it.
	var list []struct {
		ID                    string
		RepoTags, RepoDigests []string
	}
	if err := c.get(ctx, "/images/json", filters("reference", reference), &list); err != nil {
		return nil, err
	}
	out := []ImageSummary{}
	for _, i := range list {
		out = append(out, ImageSummary{i.ID, append([]string{}, i.RepoTags...), append([]string{}, i.RepoDigests...)})
	}
	return out, nil
}

func (c *Client) RemoveImage(ctx context.Context, image string) error {
	return c.delete(ctx, "/images/"+image, url.Values{"force": {"false"}, "noprune": {"false"}})
}

func (c *Client) CreateNetwork(ctx context.Context, name string, labels map[string]string) error {
	return c.post(ctx, "/networks/create", nil, map[string]any{
		"Name": name, "Driver": "bridge", "Labels": orEmpty(labels),
	})
}

func (c *Client) NetworkExists(ctx context.Context, name string) (bool, error) {
	return exists(c.get(ctx, "/networks/"+name, nil, nil))
}

func (c *Client) RemoveNetwork(ctx context.Context, name string) error {
	return c.delete(ctx, "/networks/"+name, nil)
}

func (c *Client) CreateVolume(ctx context.Context, name string, labels map[string]string) error {
	return c.post(ctx, "/volumes/create", nil, map[string]any{"Name": name, "Labels": orEmpty(labels)})
}

// VolumeExists counts only the exact name: Podman can answer for another volume
// whose name starts with name.
func (c *Client) VolumeExists(ctx context.Context, name string) (bool, error) {
	var v struct{ Name string }
	ok, err := exists(c.get(ctx, "/volumes/"+name, nil, &v))
	return ok && v.Name == name, err
}

// RemoveVolume looks first: with no volume called name, Podman removes the only
// one whose name starts with it.
func (c *Client) RemoveVolume(ctx context.Context, name string) error {
	ok, err := c.VolumeExists(ctx, name)
	if err != nil {
		return err
	}
	if !ok {
		return NotFound("no such volume: " + name)
	}
	return c.delete(ctx, "/volumes/"+name, nil)
}

func (c *Client) ListVolumes(ctx context.Context, label, value string) ([]string, error) {
	var list struct{ Volumes []struct{ Name string } }
	if err := c.get(ctx, "/volumes", filters("label", label+"="+value), &list); err != nil {
		return nil, err
	}
	out := []string{}
	for _, v := range list.Volumes {
		out = append(out, v.Name)
	}
	return out, nil
}

type apiMount struct {
	Target, Source, Type string
	ReadOnly             bool
}

type apiPortBinding struct {
	HostIP   string `json:"HostIp"`
	HostPort string
}

type apiEndpoint struct{ Aliases []string }

type apiNetworking struct{ EndpointsConfig map[string]apiEndpoint }

type apiRestart struct{ Name string }

type apiHostConfig struct {
	Mounts        []apiMount
	Binds         []string                    `json:",omitempty"`
	PortBindings  map[string][]apiPortBinding `json:",omitempty"`
	NetworkMode   string                      `json:",omitempty"`
	CapDrop       []string                    `json:",omitempty"`
	SecurityOpt   []string                    `json:",omitempty"`
	RestartPolicy *apiRestart                 `json:",omitempty"`
	ExtraHosts    []string                    `json:",omitempty"`
}

type apiCreate struct {
	Image string
	// Entrypoint is a pointer to tell none from an empty one.
	Entrypoint       *[]string `json:",omitempty"`
	Cmd              []string  `json:",omitempty"`
	Env              []string
	User             string `json:",omitempty"`
	Labels           map[string]string
	ExposedPorts     map[string]struct{} `json:",omitempty"`
	HostConfig       apiHostConfig
	NetworkingConfig *apiNetworking `json:",omitempty"`
}

func createBody(spec *ContainerSpec) apiCreate {
	b := apiCreate{
		Image: spec.Image, Cmd: spec.Cmd, Env: []string{}, User: spec.User, Labels: orEmpty(spec.Labels),
		HostConfig: apiHostConfig{
			Mounts: []apiMount{}, CapDrop: spec.CapDrop, SecurityOpt: spec.SecurityOpt, ExtraHosts: spec.ExtraHosts,
		},
	}
	h := &b.HostConfig
	if spec.Entrypoint != nil {
		b.Entrypoint = &spec.Entrypoint
	}
	for _, e := range spec.Env {
		b.Env = append(b.Env, e.Name+"="+e.Value)
	}
	for _, m := range spec.Mounts {
		if m.Kind == MountBind && m.SharedLabel {
			// `:z` can only be said in the Binds form.
			opts := "z"
			if m.ReadOnly {
				opts = "ro,z"
			}
			h.Binds = append(h.Binds, m.Source+":"+m.Target+":"+opts)
			continue
		}
		h.Mounts = append(h.Mounts, apiMount{m.Target, m.Source, strings.ToLower(string(m.Kind)), m.ReadOnly})
	}
	for _, p := range spec.Ports {
		if b.ExposedPorts == nil {
			b.ExposedPorts, h.PortBindings = map[string]struct{}{}, map[string][]apiPortBinding{}
		}
		key := fmt.Sprintf("%d/tcp", p.ContainerPort)
		b.ExposedPorts[key] = struct{}{}
		// One container port can be published on several host addresses.
		h.PortBindings[key] = append(h.PortBindings[key], apiPortBinding{p.HostIP, strconv.Itoa(int(p.HostPort))})
	}
	if n := spec.Network; n.Name != "" {
		h.NetworkMode = n.Name
		b.NetworkingConfig = &apiNetworking{map[string]apiEndpoint{n.Name: {append([]string{}, n.Aliases...)}}}
	}
	switch spec.RestartPolicy {
	case "":
	case "always", "unless-stopped", "on-failure":
		h.RestartPolicy = &apiRestart{spec.RestartPolicy}
	default:
		h.RestartPolicy = &apiRestart{"no"}
	}
	return b
}

func orEmpty(m map[string]string) map[string]string {
	if m == nil {
		return map[string]string{}
	}
	return m
}

func (c *Client) CreateContainer(ctx context.Context, spec *ContainerSpec) error {
	return c.post(ctx, "/containers/create", url.Values{"name": {spec.Name}}, createBody(spec))
}

// StartContainer is fine with a running container (304).
func (c *Client) StartContainer(ctx context.Context, name string) error {
	return c.unlessDone(ctx, "/containers/"+name+"/start", nil)
}

// StopContainer is fine with a stopped container (304).
func (c *Client) StopContainer(ctx context.Context, name string) error {
	return c.unlessDone(ctx, "/containers/"+name+"/stop", url.Values{"t": {strconv.Itoa(stopGrace)}})
}

func (c *Client) unlessDone(ctx context.Context, path string, q url.Values) error {
	err := c.call(ctx, http.MethodPost, path, q, nil, nil)
	if isStatus(err, http.StatusNotModified) {
		return nil
	}
	return failed(err)
}

func (c *Client) RemoveContainer(ctx context.Context, name string) error {
	return c.delete(ctx, "/containers/"+name, url.Values{"force": {"true"}})
}

func (c *Client) WaitContainer(ctx context.Context, name string) (int64, error) {
	// Some engines send even the headers only when the container exits, so
	// nothing but ctx limits this.
	wait := *c
	wait.timeout = 1<<63 - 1
	s, err := wait.send(ctx, http.MethodPost, "/containers/"+name+"/wait", nil, "", nil, true)
	if err != nil {
		return 0, failed(err)
	}
	defer s.Close()
	var r struct {
		StatusCode *int64
		Error      *struct{ Message string }
	}
	if err := json.NewDecoder(s).Decode(&r); err != nil {
		return 0, Failed(fmt.Sprintf("wait %s: the engine's answer broke off: %v", name, err))
	}
	if r.StatusCode == nil || *r.StatusCode == 0 && r.Error != nil && r.Error.Message != "" {
		msg := "the engine named no exit code"
		if r.Error != nil && r.Error.Message != "" {
			msg = r.Error.Message
		}
		return 0, Failed(fmt.Sprintf("wait %s: %s", name, msg))
	}
	return *r.StatusCode, nil
}

func (c *Client) ListContainers(ctx context.Context, label, value string) ([]ContainerSummary, error) {
	var list []struct {
		Names                         []string
		Image, ImageID, State, Status string
		Labels                        map[string]string
	}
	q := filters("label", label+"="+value)
	q.Set("all", "true")
	if err := c.get(ctx, "/containers/json", q, &list); err != nil {
		return nil, err
	}
	out := []ContainerSummary{}
	for _, i := range list {
		s := ContainerSummary{Image: i.Image, State: i.State, Status: i.Status, Labels: orEmpty(i.Labels), ImageID: i.ImageID}
		if len(i.Names) > 0 {
			s.Name = strings.TrimLeft(i.Names[0], "/")
		}
		out = append(out, s)
	}
	return out, nil
}

func (c *Client) Logs(ctx context.Context, name string, tail int) (string, error) {
	q := url.Values{"stdout": {"true"}, "stderr": {"true"}, "tail": {strconv.Itoa(tail)}}
	s, err := c.send(ctx, http.MethodGet, "/containers/"+name+"/logs", q, "", nil, false)
	if err != nil {
		return "", failed(err)
	}
	defer s.Close()
	b, err := io.ReadAll(io.LimitReader(s, maxAnswer))
	if err != nil {
		return "", Failed(fmt.Sprintf("logs %s: the engine's answer broke off: %v", name, err))
	}
	return unframe(b), nil
}

// unframe joins stdout and stderr. The engine puts 8 bytes before each piece
// (stream number, three zeros, length), but not for a container with a terminal.
func unframe(b []byte) string {
	var out []byte
	for len(b) > 0 {
		if len(b) < 8 || b[0] > 2 || b[1]|b[2]|b[3] != 0 {
			out = append(out, b...)
			break
		}
		n := min(uint64(binary.BigEndian.Uint32(b[4:8])), uint64(len(b)-8))
		out = append(out, b[8:8+n]...)
		b = b[8+n:]
	}
	return strings.ToValidUTF8(string(out), "\uFFFD")
}

func (c *Client) ReadFile(ctx context.Context, container, path string) ([]byte, error) {
	s, err := c.send(ctx, http.MethodGet, "/containers/"+container+"/archive", url.Values{"path": {path}}, "", nil, false)
	if err != nil {
		return nil, failed(err)
	}
	defer s.Close()
	return firstFile(s)
}

// firstFile is the contents of the first regular file in a tar archive, which the
// engine wraps a file in.
func firstFile(r io.Reader) ([]byte, error) {
	for t := tar.NewReader(r); ; {
		h, err := t.Next()
		if err == io.EOF {
			return nil, NotFound("no file in archive")
		}
		if err != nil {
			return nil, Failed(fmt.Sprintf("invalid archive: %v", err))
		}
		if h.Typeflag != tar.TypeReg {
			continue
		}
		if h.Size > maxFile {
			return nil, Failed(fmt.Sprintf("%s is too large to read out of a container", h.Name))
		}
		b, err := io.ReadAll(t)
		if err != nil {
			return nil, Failed(fmt.Sprintf("invalid archive: %v", err))
		}
		return b, nil
	}
}

func (c *Client) UploadFiles(ctx context.Context, container, dir string, files []UploadFile) error {
	archive, err := tarOf(files)
	if err != nil {
		return err
	}
	// Not `copyUIDGID`: Docker then looks the container's user up in its passwd
	// file, which fails for a numeric user. Without it the archive's owner and
	// mode are kept.
	s, err := c.send(ctx, http.MethodPut, "/containers/"+container+"/archive", url.Values{"path": {dir}},
		"application/x-tar", archive, false)
	if err != nil {
		return failed(err)
	}
	s.Close()
	return nil
}

func tarOf(files []UploadFile) ([]byte, error) {
	var b bytes.Buffer
	t := tar.NewWriter(&b)
	for _, f := range files {
		h := &tar.Header{
			Typeflag: tar.TypeReg, Name: f.Name, Size: int64(len(f.Data)), Mode: int64(f.Mode),
			Uid: f.UID, Gid: f.GID, ModTime: time.Unix(0, 0), Format: tar.FormatGNU,
		}
		if err := t.WriteHeader(h); err != nil {
			return nil, Failed(fmt.Sprintf("archive: %v", err))
		}
		if _, err := t.Write(f.Data); err != nil {
			return nil, Failed(fmt.Sprintf("archive: %v", err))
		}
	}
	if err := t.Close(); err != nil {
		return nil, Failed(fmt.Sprintf("archive: %v", err))
	}
	return b.Bytes(), nil
}
