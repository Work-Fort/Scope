// SPDX-License-Identifier: Apache-2.0

package apps

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/local/stack"
)

const (
	// LabelApp names the app that a container or volume belongs to. They also
	// carry stack.LabelLocal, so that stopping and resetting Local WorkFort
	// include them, but never stack.LabelService, which is the core stack's.
	LabelApp = "dev.workfort.app"

	logTailOnError = 40
	redacted       = "[redacted]"
	probeAppWithin = 10 * time.Second
)

func containerName(app string) string { return "workfort-app-" + app }

func volumeName(app, volume string) string { return "workfort-app-" + app + "-" + volume }

// internalURL is where Local Pylon reaches the app: the container's network alias.
func internalURL(app string, port uint16) string {
	return fmt.Sprintf("http://%s:%d", containerName(app), port)
}

// secretKey is the SecretStore key of one `secret: true` value.
func secretKey(app, name string) string { return "app." + app + ".env." + name }

func appLabels(app string) map[string]string { return stack.Labels(LabelApp, app) }

type secretValue struct{ key, value string }

// assembled is everything install creates, computed without touching the engine.
type assembled struct {
	container stack.ContainerSpec
	// dataVolumes are the managed volumes.
	dataVolumes []string
	secrets     []secretValue
}

// random32 is 32 random bytes as 64 lowercase hex characters.
func random32() string {
	var b [32]byte
	_, _ = rand.Read(b[:]) // never fails
	return hex.EncodeToString(b[:])
}

// assemble builds the container (variables, mounts, labels, network) of a spec.
// stored returns the value already kept for a secret key (reinstall).
func assemble(spec *AppInstallSpec, inputs AppInstallInputs, oidc OidcContext, stored func(key string) (string, bool)) (*assembled, error) {
	if err := validateSpec(spec); err != nil {
		return nil, err
	}
	name := containerName(spec.Name)
	c := stack.NewContainerSpec(name, spec.Container.Image)
	c.Labels = appLabels(spec.Name)
	c.Network = stack.NetworkAttach{Name: stack.Network, Aliases: []string{name}}
	c.RestartPolicy = "unless-stopped"
	c.SecurityOpt = []string{"no-new-privileges"}

	a := &assembled{dataVolumes: []string{}}
	for _, v := range spec.Container.Volumes {
		if v.Kind == volumeData {
			vol := volumeName(spec.Name, v.Name)
			c.Mounts = append(c.Mounts, stack.VolumeMount(vol, v.MountPath, v.ReadOnly))
			a.dataVolumes = append(a.dataVolumes, vol)
			continue
		}
		raw := strings.TrimSpace(inputs.Binds[v.Name])
		if raw == "" {
			if v.Required == nil || *v.Required {
				return nil, fmt.Errorf("choose a host folder for %s", v.Name)
			}
			continue
		}
		host, err := validateBindPath(raw)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", v.Name, err)
		}
		c.Mounts = append(c.Mounts, stack.BindMount(host, v.MountPath, v.ReadOnly))
	}

	for _, e := range spec.Container.Env {
		key := secretKey(spec.Name, e.Name)
		value := strings.TrimSpace(inputs.Env[e.Name])
		if value == "" {
			kept, ok := "", false
			if e.Secret {
				kept, ok = stored(key)
			}
			switch {
			case ok:
				value = kept
			case e.Generate != nil:
				value = random32()
			default:
				value = e.Default
			}
		}
		value = oidc.substitute(value)
		if strings.Contains(value, "\x00") {
			return nil, fmt.Errorf("%s cannot contain NUL", e.Name)
		}
		if strings.Contains(value, "${WORKFORT_") {
			return nil, fmt.Errorf("%s has an unknown ${WORKFORT_…} placeholder", e.Name)
		}
		if value == "" {
			if e.Required {
				return nil, fmt.Errorf("%s is required", e.Name)
			}
			continue
		}
		if e.Secret {
			a.secrets = append(a.secrets, secretValue{key, value})
		}
		c.Env = append(c.Env, stack.EnvVar{Name: e.Name, Value: value})
	}
	a.container = c
	return a, nil
}

// redact replaces every secret value (of at least 4 bytes) in text.
func redact(text string, secrets []string) string {
	// The longest first: one value can be a part of another.
	secrets = slices.SortedFunc(slices.Values(secrets), func(a, b string) int { return cmp.Compare(len(b), len(a)) })
	for _, s := range secrets {
		if len(s) >= 4 {
			text = strings.ReplaceAll(text, s, redacted)
		}
	}
	return text
}

// appRecord is an installed app (`<config>/local/apps/<name>.json`), without
// secret values.
type appRecord struct {
	Name       string `json:"name"`
	Label      string `json:"label"`
	Version    string `json:"version"`
	Image      string `json:"image"`
	Port       uint16 `json:"port"`
	HealthPath string `json:"health_path"`
	URL        string `json:"url"`
	Container  string `json:"container"`
	// SecretKeys are the SecretStore keys to delete on uninstall.
	SecretKeys []string `json:"secret_keys"`
	// DataVolumes are the managed volumes.
	DataVolumes []string `json:"data_volumes"`
	InstalledAt *string  `json:"installed_at"`
}

func appsDir(p stack.LocalPaths) string { return filepath.Join(p.Dir, "apps") }

func recordPath(p stack.LocalPaths, name string) string {
	return filepath.Join(appsDir(p), name+".json")
}

func readRecord(p stack.LocalPaths, path string) (*appRecord, error) {
	var r appRecord
	found, err := p.Read(path, &r)
	if err != nil || !found {
		return nil, err
	}
	if r.Name == "" {
		return nil, fmt.Errorf("invalid %s: it names no app", path)
	}
	return &r, nil
}

// loadRecord returns nil for an app that has none.
func loadRecord(p stack.LocalPaths, name string) (*appRecord, error) {
	if err := validateName(name); err != nil {
		return nil, err
	}
	return readRecord(p, recordPath(p, name))
}

func saveRecord(p stack.LocalPaths, r *appRecord) error {
	if err := stack.CreatePrivateDir(appsDir(p)); err != nil {
		return err
	}
	return p.Write(recordPath(p, r.Name), r)
}

// loadRecords returns the readable records, sorted by name.
func loadRecords(p stack.LocalPaths) ([]appRecord, error) {
	entries, err := os.ReadDir(appsDir(p))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read the app records: %w", err)
	}
	var out []appRecord
	for _, e := range entries {
		// A name that starts with a dot is a file still being written.
		if filepath.Ext(e.Name()) != ".json" || e.Name()[0] == '.' {
			continue
		}
		r, err := readRecord(p, filepath.Join(appsDir(p), e.Name()))
		if err != nil {
			slog.Warn("skipping an app record", "error", err)
		} else if r != nil {
			out = append(out, *r)
		}
	}
	slices.SortFunc(out, func(a, b appRecord) int { return cmp.Compare(a.Name, b.Name) })
	return out, nil
}

// ForgetAll forgets every app when Local WorkFort is reset: secrets and records.
// The containers and volumes go with all others that carry stack.LabelLocal.
func ForgetAll(p stack.LocalPaths, secrets *stack.SecretStore) error {
	records, err := loadRecords(p)
	if err != nil {
		return err
	}
	for _, r := range records {
		for _, k := range r.SecretKeys {
			if err := secrets.Delete(k); err != nil {
				return err
			}
		}
	}
	if err := os.RemoveAll(appsDir(p)); err != nil {
		return fmt.Errorf("remove app records: %w", err)
	}
	return nil
}

// appProbe says whether an app's health path answers.
type appProbe func(ctx context.Context, url, healthPath string) (bool, error)

// pylonProbe asks Local Pylon to probe the app from inside the container network:
// the host cannot reach the names there.
func pylonProbe(client *http.Client, pylonURL, token string) appProbe {
	return func(ctx context.Context, url, healthPath string) (bool, error) {
		body, err := json.Marshal(map[string]string{"url": url, "health_path": healthPath})
		if err != nil {
			return false, err
		}
		status, answer, err := send(ctx, client, token, http.MethodPost, pylonURL, "/api/admin/services/probe", body, probeAppWithin)
		if err != nil {
			return false, fmt.Errorf("probing through Local Gateway: %w", err)
		}
		if status == http.StatusUnauthorized || status == http.StatusForbidden {
			return false, errors.New("Local Gateway refused the health probe; sign in to Local WorkFort as an operator")
		}
		if !succeeded(status) {
			return false, nil
		}
		var result struct {
			Connected  bool `json:"connected"`
			StatusCode *int `json:"status_code"`
		}
		if json.Unmarshal(answer, &result) != nil {
			return false, nil
		}
		return result.Connected && (result.StatusCode == nil || succeeded(*result.StatusCode)), nil
	}
}

// AppStatus is what the App Store shows per app.
type AppStatus struct {
	Name      string  `json:"name"`
	Label     string  `json:"label"`
	Version   string  `json:"version"`
	Image     string  `json:"image"`
	URL       *string `json:"url"`
	Container string  `json:"container"`
	// State is `running`, `starting`, `unhealthy`, `stopped` or `missing`.
	State string `json:"state"`
	// Detail is the engine's own text (`Up 3 minutes`, `Exited (1) …`).
	Detail string `json:"detail"`
}

// InstallResult is the answer of local_app_install.
type InstallResult struct {
	// URL is what to register with Pylon.
	URL string `json:"url"`
}

func appState(c *stack.ContainerSummary) string {
	if c == nil {
		return "missing"
	}
	status := strings.ToLower(c.Status)
	switch c.State {
	case "running":
		if strings.Contains(status, "(unhealthy)") {
			return "unhealthy"
		}
		if strings.Contains(status, "(health: starting)") {
			return "starting"
		}
		return "running"
	case "restarting":
		return "unhealthy"
	case "created":
		return "starting"
	}
	return "stopped"
}

func ignoreMissing(err error) error {
	if stack.IsNotFound(err) {
		return nil
	}
	return err
}

// manager installs and runs catalog apps on the Local WorkFort engine, next to
// the core services.
type manager struct {
	engine        stack.Engine
	paths         stack.LocalPaths
	secrets       *stack.SecretStore
	readyTimeout  time.Duration
	readyInterval time.Duration
}

func (m *manager) storedSecret(key string) (string, bool) {
	v, ok, err := m.secrets.Get(key)
	if err != nil {
		slog.Warn("reading an app secret", "error", err)
		return "", false
	}
	return v, ok
}

// container returns the app's container, or nil.
func (m *manager) container(ctx context.Context, name string) (*stack.ContainerSummary, error) {
	list, err := m.engine.ListContainers(ctx, LabelApp, name)
	if err != nil {
		return nil, err
	}
	for i := range list {
		if list[i].Name == containerName(name) {
			return &list[i], nil
		}
	}
	return nil, nil
}

// install pulls, creates the volumes, stores the secrets, (re)creates and starts
// the container, and waits until its health path answers.
func (m *manager) install(ctx context.Context, spec *AppInstallSpec, inputs AppInstallInputs, oidc OidcContext, ready appProbe) (*InstallResult, error) {
	if err := validateSpec(spec); err != nil {
		return nil, err
	}
	info, err := m.engine.Info(ctx)
	if err != nil {
		return nil, err
	}
	if err := checkPlatform(spec.Container.Platforms, info.OS, info.Arch); err != nil {
		return nil, err
	}
	up, err := m.engine.NetworkExists(ctx, stack.Network)
	if err != nil {
		return nil, err
	}
	if !up {
		return nil, errors.New("Local WorkFort is not running; start it first")
	}
	a, err := assemble(spec, inputs, oidc, m.storedSecret)
	if err != nil {
		return nil, err
	}
	var values []string
	for _, s := range a.secrets {
		values = append(values, s.value)
	}
	if err := m.prepare(ctx, spec, a); err != nil {
		return nil, errors.New(redact(err.Error(), values))
	}

	// Secrets and the record first, so a failed install can be uninstalled.
	record, err := m.keep(spec, a)
	if err != nil {
		return nil, err
	}
	if err := m.run(ctx, &a.container); err != nil {
		return nil, errors.New(redact(err.Error(), values))
	}
	if err := m.waitReady(ctx, record, ready, values); err != nil {
		return nil, err
	}
	return &InstallResult{URL: record.URL}, nil
}

// prepare brings the image and the managed volumes to the engine.
func (m *manager) prepare(ctx context.Context, spec *AppInstallSpec, a *assembled) error {
	if err := ensureImage(ctx, m.engine, spec.Container.Image); err != nil {
		return err
	}
	for _, v := range a.dataVolumes {
		exists, err := m.engine.VolumeExists(ctx, v)
		if err != nil {
			return err
		}
		if !exists {
			if err := m.engine.CreateVolume(ctx, v, appLabels(spec.Name)); err != nil {
				return err
			}
		}
	}
	return nil
}

func ensureImage(ctx context.Context, engine stack.Engine, image string) error {
	exists, err := engine.ImageExists(ctx, image)
	if err != nil || exists {
		return err
	}
	if err := engine.PullImage(ctx, image); err != nil {
		return fmt.Errorf("pulling %s: %w", image, err)
	}
	return nil
}

// keep stores the secrets and the record of an app.
func (m *manager) keep(spec *AppInstallSpec, a *assembled) (*appRecord, error) {
	previous, err := loadRecord(m.paths, spec.Name)
	if err != nil {
		return nil, err
	}
	keys := []string{}
	for _, s := range a.secrets {
		if err := m.secrets.Set(s.key, s.value); err != nil {
			return nil, err
		}
		keys = append(keys, s.key)
	}
	if previous != nil {
		// Keys a former version had stay listed until uninstall.
		for _, k := range previous.SecretKeys {
			if !slices.Contains(keys, k) {
				keys = append(keys, k)
			}
		}
	}
	label := spec.Label
	if strings.TrimSpace(label) == "" {
		label = spec.Name
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	r := &appRecord{
		Name:        spec.Name,
		Label:       label,
		Version:     spec.Version,
		Image:       spec.Container.Image,
		Port:        spec.Container.Port,
		HealthPath:  spec.Container.healthPath(),
		URL:         internalURL(spec.Name, spec.Container.Port),
		Container:   a.container.Name,
		SecretKeys:  keys,
		DataVolumes: a.dataVolumes,
		InstalledAt: &now,
	}
	return r, saveRecord(m.paths, r)
}

// run replaces the container and starts it.
func (m *manager) run(ctx context.Context, c *stack.ContainerSpec) error {
	_ = m.engine.StopContainer(ctx, c.Name)
	if err := ignoreMissing(m.engine.RemoveContainer(ctx, c.Name)); err != nil {
		return err
	}
	if err := m.engine.CreateContainer(ctx, c); err != nil {
		return fmt.Errorf("creating %s: %w", c.Name, err)
	}
	if err := m.engine.StartContainer(ctx, c.Name); err != nil {
		return fmt.Errorf("starting %s: %w", c.Name, err)
	}
	return nil
}

func (m *manager) waitReady(ctx context.Context, r *appRecord, ready appProbe, secrets []string) error {
	deadline := time.Now().Add(m.readyTimeout)
	for {
		c, err := m.container(ctx, r.Name)
		if err != nil {
			return err
		}
		if c == nil || c.State == "exited" || c.State == "dead" {
			return m.failure(ctx, r.Name, "stopped while starting", secrets)
		}
		ok, err := ready(ctx, r.URL, r.HealthPath)
		if err != nil || ok {
			return err
		}
		if !time.Now().Before(deadline) {
			return m.failure(ctx, r.Name, "did not answer "+r.HealthPath+" in time", secrets)
		}
		if err := sleep(ctx, m.readyInterval); err != nil {
			return err
		}
	}
}

// failure is an error with the end of the app's log.
func (m *manager) failure(ctx context.Context, name, what string, secrets []string) error {
	msg := name + " " + what
	logs, _ := m.engine.Logs(ctx, containerName(name), logTailOnError)
	if logs = strings.TrimSpace(logs); logs != "" {
		msg += ": " + logs
	}
	return errors.New(redact(msg, secrets))
}

func statusOf(r *appRecord, name string, c *stack.ContainerSummary) AppStatus {
	s := AppStatus{Name: name, Label: name, Container: containerName(name), State: appState(c)}
	if c != nil {
		s.Image, s.Detail = c.Image, c.Status
	}
	if r != nil {
		s.Label, s.Version, s.Image, s.URL = r.Label, r.Version, r.Image, &r.URL
	}
	return s
}

// list returns every installed app, also containers whose record is gone.
func (m *manager) list(ctx context.Context) ([]AppStatus, error) {
	records, err := loadRecords(m.paths)
	if err != nil {
		return nil, err
	}
	all, err := m.engine.ListContainers(ctx, stack.LabelLocal, "1")
	if err != nil {
		return nil, err
	}
	containers := map[string]*stack.ContainerSummary{}
	for i := range all {
		if app, ok := all[i].Labels[LabelApp]; ok {
			containers[app] = &all[i]
		}
	}
	out := []AppStatus{}
	for i := range records {
		r := &records[i]
		out = append(out, statusOf(r, r.Name, containers[r.Name]))
		delete(containers, r.Name)
	}
	for name, c := range containers {
		if validateName(name) == nil {
			out = append(out, statusOf(nil, name, c))
		}
	}
	slices.SortFunc(out, func(a, b AppStatus) int { return cmp.Compare(a.Name, b.Name) })
	return out, nil
}

func (m *manager) status(ctx context.Context, name string) (*AppStatus, error) {
	r, err := loadRecord(m.paths, name)
	if err != nil {
		return nil, err
	}
	c, err := m.container(ctx, name)
	if err != nil {
		return nil, err
	}
	if r == nil && c == nil {
		return nil, fmt.Errorf("%s is not installed", name)
	}
	s := statusOf(r, name, c)
	return &s, nil
}

func (m *manager) start(ctx context.Context, name string) (*AppStatus, error) {
	if err := validateName(name); err != nil {
		return nil, err
	}
	c, err := m.container(ctx, name)
	if err != nil {
		return nil, err
	}
	if c == nil {
		return nil, fmt.Errorf("%s has no container; install it again", name)
	}
	if err := m.engine.StartContainer(ctx, containerName(name)); err != nil {
		return nil, err
	}
	return m.status(ctx, name)
}

func (m *manager) stop(ctx context.Context, name string) (*AppStatus, error) {
	if err := validateName(name); err != nil {
		return nil, err
	}
	if err := ignoreMissing(m.engine.StopContainer(ctx, containerName(name))); err != nil {
		return nil, err
	}
	return m.status(ctx, name)
}

// logs returns the last tail lines, with the stored secrets redacted.
func (m *manager) logs(ctx context.Context, name string, tail int) (string, error) {
	r, err := loadRecord(m.paths, name)
	if err != nil {
		return "", err
	}
	c, err := m.container(ctx, name)
	if err != nil {
		return "", err
	}
	if c == nil {
		return "", fmt.Errorf("%s has no container", name)
	}
	text, err := m.engine.Logs(ctx, containerName(name), min(max(tail, 1), 10_000))
	if err != nil {
		return "", err
	}
	var secrets []string
	if r != nil {
		for _, k := range r.SecretKeys {
			if v, ok := m.storedSecret(k); ok {
				secrets = append(secrets, v)
			}
		}
	}
	return redact(text, secrets), nil
}

// uninstall removes the container, every stored secret of the app and its record;
// with removeData also its managed volumes. Folders of the user's are never touched.
func (m *manager) uninstall(ctx context.Context, name string, removeData bool) error {
	r, err := loadRecord(m.paths, name)
	if err != nil {
		return err
	}
	_ = m.engine.StopContainer(ctx, containerName(name))
	if err := ignoreMissing(m.engine.RemoveContainer(ctx, containerName(name))); err != nil {
		return err
	}
	var volumes []string
	if r != nil {
		volumes = r.DataVolumes
		for _, k := range r.SecretKeys {
			if err := m.secrets.Delete(k); err != nil {
				return err
			}
		}
	}
	if removeData {
		labelled, err := m.engine.ListVolumes(ctx, LabelApp, name)
		if err != nil {
			return err
		}
		for _, v := range labelled {
			if !slices.Contains(volumes, v) {
				volumes = append(volumes, v)
			}
		}
		for _, v := range volumes {
			if err := ignoreMissing(m.engine.RemoveVolume(ctx, v)); err != nil {
				return err
			}
		}
	}
	return m.paths.Remove(recordPath(m.paths, name))
}
