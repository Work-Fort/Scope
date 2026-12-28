// SPDX-License-Identifier: Apache-2.0

package stack

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	NetworkVolume = "workfort-network"
	NetworkDir    = "/run/workfort/network"
	ProxyFile     = "proxy.env"
	CAFile        = "extra-ca.pem"
	// HelperUID is the user Adjutant images run as.
	HelperUID = 1000

	writerContainer = "workfort-network-writer"
	pushTimeout     = 15 * time.Second
)

// NetworkConfig is the company proxy and extra certificates. The full settings,
// proxy password included, live in the keychain. They are pushed to Flow and
// Combine straight from there: their GET answers leave the password out, so they
// are never read back and re-sent. Helper containers get them as files on the
// NetworkVolume, readable by uid 1000 only.
type NetworkConfig struct {
	HTTPProxy  *string `json:"http_proxy"`
	HTTPSProxy *string `json:"https_proxy"`
	// ProxyUsername and ProxyPassword apply to both proxies unless their URL
	// already has credentials.
	ProxyUsername *string `json:"proxy_username"`
	ProxyPassword *string `json:"proxy_password"`
	NoProxy       *string `json:"no_proxy"`
	// ExtraCAPEM are PEM certificates to trust in addition to the normal ones.
	ExtraCAPEM *string `json:"extra_ca_pem"`
}

// String, GoString and LogValue hide the user name and password.
func (c NetworkConfig) String() string {
	v := c.View()
	show := func(s *string) string {
		if s == nil {
			return "none"
		}
		return *s
	}
	return fmt.Sprintf("NetworkConfig{http_proxy: %s, https_proxy: %s, has_credentials: %t, no_proxy: %s, extra_ca_pem: %d bytes}",
		show(v.HTTPProxy), show(v.HTTPSProxy), v.HasCredentials, show(v.NoProxy), len(trimmed(c.ExtraCAPEM)))
}
func (c NetworkConfig) GoString() string     { return c.String() }
func (c NetworkConfig) LogValue() slog.Value { return slog.StringValue(c.String()) }

// NetworkConfigView is what the UI sees: never the user name or password.
type NetworkConfigView struct {
	HTTPProxy      *string `json:"http_proxy"`
	HTTPSProxy     *string `json:"https_proxy"`
	HasCredentials bool    `json:"has_credentials"`
	NoProxy        *string `json:"no_proxy"`
	ExtraCAPEM     *string `json:"extra_ca_pem"`
	ExtraCACount   int     `json:"extra_ca_count"`
}

func (c NetworkConfig) HasCredentials() bool {
	if trimmed(c.ProxyUsername) != "" || trimmed(c.ProxyPassword) != "" {
		return true
	}
	for _, p := range []*string{c.HTTPProxy, c.HTTPSProxy} {
		if u := trimmed(p); u != "" {
			if _, had := RedactProxy(u); had {
				return true
			}
		}
	}
	return false
}

func (c NetworkConfig) View() NetworkConfigView {
	some := func(s string) *string {
		if s == "" {
			return nil
		}
		return &s
	}
	redacted := func(p *string) *string {
		if u := trimmed(p); u != "" {
			r, _ := RedactProxy(u)
			return &r
		}
		return nil
	}
	pem := trimmed(c.ExtraCAPEM)
	return NetworkConfigView{
		HTTPProxy: redacted(c.HTTPProxy), HTTPSProxy: redacted(c.HTTPSProxy), HasCredentials: c.HasCredentials(),
		NoProxy: some(trimmed(c.NoProxy)), ExtraCAPEM: some(pem), ExtraCACount: CountPEMCertificates(pem),
	}
}

func (c NetworkConfig) Validate() error {
	for _, p := range []struct {
		name string
		url  *string
	}{{"HTTP proxy", c.HTTPProxy}, {"HTTPS proxy", c.HTTPSProxy}} {
		raw := trimmed(p.url)
		if raw == "" {
			continue
		}
		u, ok := parseProxyURL(raw)
		if !ok {
			return fmt.Errorf("the %s is not a URL", p.name)
		}
		if u.scheme != "http" && u.scheme != "https" || u.host == "" {
			return fmt.Errorf("the %s must be an http:// or https:// URL", p.name)
		}
	}
	if (trimmed(c.ProxyUsername) != "" || trimmed(c.ProxyPassword) != "") && !c.HasProxy() {
		return errors.New("a proxy user name or password needs a proxy")
	}
	if pem := trimmed(c.ExtraCAPEM); pem != "" && CountPEMCertificates(pem) == 0 {
		return errors.New("the extra certificates are not PEM certificates")
	}
	return nil
}

// withCredentials is the proxy URL with the URL-encoded user name and password,
// or "".
func (c NetworkConfig) withCredentials(proxy *string) string {
	raw := trimmed(proxy)
	u, ok := parseProxyURL(raw)
	if raw == "" || !ok {
		return ""
	}
	if !u.hasCredentials() && u.host != "" {
		u.user, u.password = encodeUserinfo(trimmed(c.ProxyUsername)), encodeUserinfo(trimmed(c.ProxyPassword))
	}
	s := u.String()
	// A bare origin gets a trailing `/`; proxies don't want one.
	if !strings.HasSuffix(raw, "/") {
		s = strings.TrimRight(s, "/")
	}
	return s
}

// EffectiveHTTPProxy contains the password; "" without such a proxy.
func (c NetworkConfig) EffectiveHTTPProxy() string { return c.withCredentials(c.HTTPProxy) }

// EffectiveHTTPSProxy contains the password; "" without such a proxy.
func (c NetworkConfig) EffectiveHTTPSProxy() string { return c.withCredentials(c.HTTPSProxy) }

func (c NetworkConfig) HasProxy() bool {
	return trimmed(c.HTTPProxy) != "" || trimmed(c.HTTPSProxy) != ""
}

// PushBody is the body of Flow's `PUT /v1/agent-network` and Combine's
// `PUT /api/v1/network`.
func (c NetworkConfig) PushBody() []byte {
	b, _ := json.Marshal(map[string]string{ // strings always marshal
		"http_proxy":  c.EffectiveHTTPProxy(),
		"https_proxy": c.EffectiveHTTPSProxy(),
		"no_proxy":    trimmed(c.NoProxy),
		"ca_bundle":   trimmed(c.ExtraCAPEM),
	})
	return b
}

// ProxyEnvFile is `proxy.env` for ADJUTANT_PROXY_FILE: one literal `NAME=value`
// per line; "" without a proxy.
func (c NetworkConfig) ProxyEnvFile() string {
	if !c.HasProxy() {
		return ""
	}
	var b strings.Builder
	if p := c.EffectiveHTTPProxy(); p != "" {
		b.WriteString("HTTP_PROXY=" + p + "\n")
	}
	if p := c.EffectiveHTTPSProxy(); p != "" {
		b.WriteString("HTTPS_PROXY=" + p + "\n")
	}
	if n := trimmed(c.NoProxy); n != "" {
		b.WriteString("NO_PROXY=" + strings.NewReplacer("\n", "", "\r", "").Replace(n) + "\n")
	}
	return b.String()
}

// KeepCredentials takes the stored user name and password into c when it has
// none, so a page that never saw them can save the other settings.
func (c *NetworkConfig) KeepCredentials(stored NetworkConfig) {
	if c.HasProxy() && trimmed(c.ProxyUsername) == "" && trimmed(c.ProxyPassword) == "" {
		c.ProxyUsername, c.ProxyPassword = stored.ProxyUsername, stored.ProxyPassword
	}
}

// LoadNetworkConfig is the zero NetworkConfig when nothing is stored.
func LoadNetworkConfig(s *SecretStore) (NetworkConfig, error) {
	var c NetworkConfig
	v, ok, err := s.Get(NetworkConfigKey)
	if err != nil || !ok {
		return c, err
	}
	if err := json.Unmarshal([]byte(v), &c); err != nil {
		return NetworkConfig{}, fmt.Errorf("stored network settings: %w", err)
	}
	return c, nil
}

func SaveNetworkConfig(s *SecretStore, c NetworkConfig) error {
	if err := c.Validate(); err != nil {
		return err
	}
	b, err := plainJSON(c, "")
	if err != nil {
		return err
	}
	return s.Set(NetworkConfigKey, string(b))
}

// PushTarget is where a service's network endpoint is.
type PushTarget struct{ Service, URL string }

func PushTargets(flowBase, combineBase string) []PushTarget {
	return []PushTarget{
		{"flow", strings.TrimRight(flowBase, "/") + "/v1/agent-network"},
		{"combine", strings.TrimRight(combineBase, "/") + "/api/v1/network"},
	}
}

type PushResult struct {
	Service string `json:"service"`
	OK      bool   `json:"ok"`
	Error   string `json:"error,omitempty"`
}

// PushNetworkConfig replaces the settings in each service with the full settings
// (PUT only).
func PushNetworkConfig(ctx context.Context, client *http.Client, c NetworkConfig, targets []PushTarget, bearer string) []PushResult {
	body, out := c.PushBody(), []PushResult{}
	for _, t := range targets {
		r := PushResult{Service: t.Service}
		if status, err := put(ctx, client, t.URL, bearer, body); err != nil {
			r.Error = fmt.Sprintf("%s could not be reached: %v", t.Service, err)
		} else if status < 200 || status > 299 {
			// The answer may describe the proxy; keep only the status.
			r.Error = fmt.Sprintf("%s answered %d", t.Service, status)
		} else {
			r.OK = true
		}
		out = append(out, r)
	}
	return out
}

func put(ctx context.Context, client *http.Client, to, bearer string, body []byte) (int, error) {
	ctx, cancel := context.WithTimeout(ctx, pushTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, to, bytes.NewReader(body))
	if err != nil {
		return 0, withoutURL(err)
	}
	req.Header.Set("Authorization", "Bearer "+bearer)
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return 0, withoutURL(err)
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	return resp.StatusCode, nil
}

func withoutURL(err error) error {
	var u *url.Error
	if errors.As(err, &u) {
		return u.Err
	}
	return err
}

// NetworkRuntime is how helper containers get the settings.
type NetworkRuntime struct {
	// Volume to mount read-only at NetworkDir, or "" when there are no files.
	Volume string
	Env    []EnvVar
}

func (r NetworkRuntime) Apply(spec *ContainerSpec) {
	if r.Volume != "" {
		spec.Mounts = append(spec.Mounts, VolumeMount(r.Volume, NetworkDir, true))
	}
	spec.Env = append(spec.Env, r.Env...)
}

// RuntimeFiles are the files helper containers mount at NetworkDir.
func RuntimeFiles(c NetworkConfig) []UploadFile {
	var files []UploadFile
	if p := c.ProxyEnvFile(); p != "" {
		files = append(files, UploadFile{Name: ProxyFile, Data: []byte(p), Mode: 0o400, UID: HelperUID, GID: HelperUID})
	}
	if pem := trimmed(c.ExtraCAPEM); pem != "" {
		files = append(files, UploadFile{Name: CAFile, Data: []byte(pem + "\n"), Mode: 0o444, UID: HelperUID, GID: HelperUID})
	}
	return files
}

// RuntimeLayout is how a container mounts the settings of c from volume, without
// writing anything: the same answer as WriteRuntimeTo.
func RuntimeLayout(c NetworkConfig, volume string) NetworkRuntime {
	var r NetworkRuntime
	for _, f := range RuntimeFiles(c) {
		name := "ADJUTANT_EXTRA_CA_FILE"
		if f.Name == ProxyFile {
			name = "ADJUTANT_PROXY_FILE"
		}
		r.Volume = volume
		r.Env = append(r.Env, EnvVar{name, NetworkDir + "/" + f.Name})
	}
	return r
}

// WriteRuntime rewrites the NetworkVolume from c (a fresh volume, so a removed
// password doesn't linger) and returns how to mount it. image is one that is
// already pulled; the container made from it never runs.
func WriteRuntime(ctx context.Context, engine Engine, image string, c NetworkConfig) (NetworkRuntime, error) {
	return WriteRuntimeTo(ctx, engine, image, c, NetworkVolume)
}

// WriteRuntimeTo is WriteRuntime into a volume of its own, for a container that
// stays (the shared volume can't be removed while one uses it). The container
// must be gone before this is called.
func WriteRuntimeTo(ctx context.Context, engine Engine, image string, c NetworkConfig, volume string) (NetworkRuntime, error) {
	writer := writerContainer
	if volume != NetworkVolume {
		writer = volume + "-writer"
	}
	_ = engine.RemoveContainer(ctx, writer) // left by a crash
	if err := engine.RemoveVolume(ctx, volume); err != nil && !IsNotFound(err) {
		return NetworkRuntime{}, fmt.Errorf("the network settings volume is in use: %w", err)
	}
	files := RuntimeFiles(c)
	if len(files) == 0 {
		return NetworkRuntime{}, nil
	}
	if err := engine.CreateVolume(ctx, volume, Labels(LabelService, "network")); err != nil {
		return NetworkRuntime{}, err
	}
	spec := NewContainerSpec(writer, image)
	spec.Labels = Labels(LabelService, "network")
	spec.Entrypoint = []string{"true"}
	spec.Mounts = []Mount{VolumeMount(volume, NetworkDir, false)}
	if err := engine.CreateContainer(ctx, &spec); err != nil {
		return NetworkRuntime{}, err
	}
	err := engine.UploadFiles(ctx, writer, NetworkDir, files)
	// Also after a cancel: the container would keep the volume in use.
	cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), pushTimeout)
	defer cancel()
	_ = engine.RemoveContainer(cleanup, writer)
	if err != nil {
		return NetworkRuntime{}, err
	}
	return RuntimeLayout(c, volume), nil
}
