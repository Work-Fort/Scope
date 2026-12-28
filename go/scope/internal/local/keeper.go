// SPDX-License-Identifier: Apache-2.0

package local

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"

	"github.com/Work-Fort/Scope/go/scope/internal/local/stack"
)

// A sign-in keeper is an Adjutant container that signs accounts in and keeps
// them signed in, using its own Hive key: the auth keeper (adjutant-native:
// ChatGPT plans, API keys) and the login keeper (adjutant-acp: Claude and
// Antigravity accounts). local-stack.json has one switch per keeper, default
// off. All of this applies only to a keeper whose switch is on AND whose key
// this install has. While a keeper is off nothing is created for it: no
// container, no volume, no folder, and neither Hive nor Flow hear of it.
//
// The keeper's Hive key goes from the secret store straight into the keeper's
// private state volume through the engine, before the first start. It is never
// put in the environment, a label, the command, a log, an event or an error.

const (
	// keeperShareMount is the share folder as the keeper sees it (Adjutant's
	// ADJUTANT_AUTH_SHARE_DIR default).
	keeperShareMount = "/run/workfort-auth"
	// keeperStateDir is the keeper's private state (Adjutant's ADJUTANT_STATE_DIR default).
	keeperStateDir      = "/state"
	keeperTokenFileName = "hive-token"
	// keeperPrepareContainer is the one-off container that gives or empties a
	// share folder as root.
	keeperPrepareContainer = "workfort-keeper-prepare"
)

// keeperDef is what differs between keepers.
type keeperDef struct {
	// name in local-stack.json, in the secret store and as its Hive identity.
	name string
	// image of the manifest that it runs. Each holds both runtimes;
	// ADJUTANT_RUNTIME says which one starts.
	image func(m *stack.Manifest) stack.ImageRef
	// tools mounts the workers' tools volume read-only at the manifest's tools
	// path (the images of such a keeper carry no vendor CLIs).
	tools bool
	// toolPaths are variables that name a program inside the tools mount.
	// Adjutant resolves claude once at its start, so a path is needed for a CLI
	// that is downloaded later.
	toolPaths []stack.EnvVar
	// modeEnv puts Adjutant into this keeper's mode.
	modeEnv []stack.EnvVar
	// shareEnv names the share folder inside the container.
	shareEnv string
	// hiveEnv is Hive's setting that names this keeper.
	hiveEnv string
	// flowDirEnv is Flow's setting for this keeper's folder, as the host sees it.
	flowDirEnv string
}

// keeperDefs are the keepers this build can run.
var keeperDefs = []*keeperDef{
	{
		name:     "auth-keeper",
		image:    func(m *stack.Manifest) stack.ImageRef { return m.Adjutant.Native },
		modeEnv:  []stack.EnvVar{{Name: "ADJUTANT_RUNTIME", Value: "adjutant-native"}, {Name: "ADJUTANT_AUTH_KEEPER", Value: "true"}},
		shareEnv: "ADJUTANT_AUTH_KEEPER_SHARE_DIR", hiveEnv: "HIVE_DEFAULT_KEEPER", flowDirEnv: "FLOW_LOCAL_AUTH_KEEPER_DIR",
	},
	{
		name:      "login-keeper",
		image:     func(m *stack.Manifest) stack.ImageRef { return m.Adjutant.ACP },
		tools:     true,
		toolPaths: []stack.EnvVar{{Name: "CLAUDE_CODE_EXECUTABLE", Value: "bin/claude"}},
		modeEnv:   []stack.EnvVar{{Name: "ADJUTANT_RUNTIME", Value: "adjutant-acp"}, {Name: "ADJUTANT_AUTH_KEEPER", Value: "true"}},
		shareEnv:  "ADJUTANT_AUTH_KEEPER_SHARE_DIR", hiveEnv: "HIVE_DEFAULT_LOGIN_KEEPER", flowDirEnv: "FLOW_LOCAL_LOGIN_KEEPER_DIR",
	},
}

// keeperStateVolume: only this keeper mounts it, and it stays across restarts
// and updates (local_reset removes it).
func keeperStateVolume(keeper string) string { return "workfort-" + keeper + "-state" }

// keeperNetworkVolume is the keeper's own copy of the proxy and certificate settings.
func keeperNetworkVolume(keeper string) string { return "workfort-" + keeper + "-network" }

// keeperPlan is a keeper that runs in this install: its switch is on and it has its key.
type keeperPlan struct {
	def *keeperDef
	// shareHost is the share folder as the host sees it (Flow hands it to the engine).
	shareHost string
}

// activeKeepers are the keepers that run. A key that can't be read counts as missing.
func (o *orchestrator) activeKeepers() []keeperPlan {
	var out []keeperPlan
	for _, d := range keeperDefs {
		if !o.manifest.KeeperEnabled(d.name) {
			continue
		}
		_, ok, err := stack.KeeperKey(o.secrets, d.name)
		if err != nil {
			slog.Warn("Local WorkFort keeper key", "keeper", d.name, "error", err)
		}
		if ok && err == nil {
			out = append(out, keeperPlan{d, hostPath(o.paths.KeeperShareDir(d.name))})
		}
	}
	return out
}

func hostPath(p string) string {
	if abs, err := filepath.Abs(p); err == nil {
		return abs
	}
	return p
}

// keeperSpec is the long-running container of a keeper. net is how it gets the
// proxy and extra certificates, as for the other Adjutant containers.
func keeperSpec(m *stack.Manifest, plan keeperPlan, net stack.NetworkRuntime) *stack.ContainerSpec {
	def := plan.def
	image := def.image(m)
	spec := stack.NewContainerSpec(containerName(def.name), image.Reference())
	spec.Labels = stack.Labels(stack.LabelService, def.name)
	spec.Network = stack.NetworkAttach{Name: stack.Network, Aliases: []string{def.name}}
	spec.RestartPolicy = "unless-stopped"
	spec.CapDrop = []string{"NET_RAW", "NET_ADMIN"}
	spec.SecurityOpt = []string{"no-new-privileges"}
	spec.Env = slices.Clone(def.modeEnv)
	addEnv(&spec, def.shareEnv, keeperShareMount)
	addEnv(&spec, "HIVE_URL", fmt.Sprintf("http://hive:%d", svc(m, "hive").HTTP().Container))
	addEnv(&spec, "HIVE_TOKEN_FILE", keeperStateDir+"/"+keeperTokenFileName)
	addEnv(&spec, "ADJUTANT_STATE_DIR", keeperStateDir)
	spec.Mounts = []stack.Mount{
		stack.SharedBindMount(plan.shareHost, keeperShareMount, false),
		stack.VolumeMount(keeperStateVolume(def.name), keeperStateDir, false),
	}
	if def.tools {
		for _, e := range def.toolPaths {
			addEnv(&spec, e.Name, strings.TrimRight(m.Tools.Mount, "/")+"/"+e.Value)
		}
		// Read-only: the keeper only finds the CLIs the user downloads.
		spec.Mounts = append(spec.Mounts, stack.VolumeMount(m.Tools.Volume, m.Tools.Mount, true))
	}
	net.Apply(&spec)
	stamp(&spec, image.Image)
	return &spec
}

// prepareShareDir creates the share folder (mode 0700) or sets that mode on the
// existing one. A symbolic link or a file in its place is refused.
func prepareShareDir(path string) error {
	md, err := os.Lstat(path)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		if err := stack.CreatePrivateDir(path); err != nil {
			return err
		}
	case err != nil:
		return err
	case md.Mode()&(fs.ModeSymlink|fs.ModeIrregular) != 0:
		return fmt.Errorf("%s is a symbolic link; the keeper's folder must be a real folder", path)
	case !md.IsDir():
		return fmt.Errorf("%s is not a folder", path)
	}
	if runtime.GOOS == "windows" {
		return nil
	}
	// Not permitted: the folder belongs to the keeper's user now (see
	// giveShareDirToKeeper); it got its mode when it was made.
	if err := os.Chmod(path, 0o700); err != nil && !errors.Is(err, fs.ErrPermission) {
		return err
	}
	return nil
}

// removeShareDir removes the share folder without following symbolic links: a
// link in its place goes, its target stays; links inside it go, their targets stay.
func removeShareDir(path string) error {
	if _, err := os.Lstat(path); errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	// An emptied folder may still belong to the keeper's user: the computer's
	// user can delete it but not open it, which RemoveAll may have to do.
	if os.Remove(path) == nil {
		return nil
	}
	return os.RemoveAll(path)
}

// keeperOutcome is what reconcileKeepers did for a keeper.
type keeperOutcome string

const (
	// keeperUnchanged: running with the right settings.
	keeperUnchanged keeperOutcome = "unchanged"
	// keeperStarted: an existing container was started.
	keeperStarted keeperOutcome = "started"
	// keeperCreated: a container was created (also again, for another image or settings).
	keeperCreated keeperOutcome = "created"
	// keeperRemoved: the keeper is off (or has no key here) and its container was removed.
	keeperRemoved keeperOutcome = "removed"
	// keeperFailed: it could not be set up; the rest of Local WorkFort goes on.
	keeperFailed keeperOutcome = "failed"
)

type keeperResult struct {
	name    string
	outcome keeperOutcome
}

// KeeperStatus is what local_status shows of a keeper.
type KeeperStatus struct {
	Name      string `json:"name"`
	Container string `json:"container"`
	// Enabled is the switch in local-stack.json.
	Enabled bool `json:"enabled"`
	// HasKey: this install has the keeper's key (an install set up before Pylon
	// v0.21.0 has none; only local_reset can fix that).
	HasKey bool `json:"has_key"`
	// Kinds are the account kinds it signs in, from local-stack.json.
	Kinds []string `json:"kinds"`
	// State is the engine's (running, exited, …) or missing.
	State string `json:"state"`
}

func keeperRuns(c stack.ContainerSummary) bool {
	return c.State == "running" || c.State == "restarting"
}

// networkConfig is the proxy settings from the keychain; unreadable settings
// count as none.
func (o *orchestrator) networkConfig() stack.NetworkConfig {
	cfg, err := stack.LoadNetworkConfig(o.secrets)
	if err != nil {
		slog.Warn("Local WorkFort network settings", "error", err)
		return stack.NetworkConfig{}
	}
	return cfg
}

func (o *orchestrator) keeperStatuses(all map[string]stack.ContainerSummary) []KeeperStatus {
	var out []KeeperStatus
	for _, d := range keeperDefs {
		_, hasKey, err := stack.KeeperKey(o.secrets, d.name)
		k := KeeperStatus{
			Name: d.name, Container: containerName(d.name), Enabled: o.manifest.KeeperEnabled(d.name),
			HasKey: hasKey && err == nil, Kinds: []string{}, State: stateOf(all, containerName(d.name)),
		}
		if kinds := o.manifest.Keepers[d.name].Kinds; kinds != nil {
			k.Kinds = kinds
		}
		out = append(out, k)
	}
	return out
}

func (o *orchestrator) keeperFailed(name string, err error) keeperOutcome {
	o.emit("keeper", name, "error", err.Error())
	return keeperFailed
}

// reconcileKeepers brings every keeper container to what the manifest and this
// install ask for. Needs Hive to be up, so it runs after the services. A keeper
// that can't be set up is reported (event keeper, status error) and never stops
// Local WorkFort.
func (o *orchestrator) reconcileKeepers(ctx context.Context) []keeperResult {
	existing, err := o.containersByName(ctx)
	if err != nil {
		o.keeperFailed("", err)
		return nil
	}
	plans := o.activeKeepers()
	var out []keeperResult
	for _, d := range keeperDefs {
		c, there := existing[containerName(d.name)]
		i := slices.IndexFunc(plans, func(p keeperPlan) bool { return p.def == d })
		if i < 0 {
			if o.manifest.KeeperEnabled(d.name) {
				o.keeperFailed(d.name, fmt.Errorf("%s is not started: this install has no key for it "+
					"(Local WorkFort was set up before keys were made; reset it to get them)", d.name))
			}
			if there {
				outcome := keeperRemoved
				if err := o.removeKeeperContainer(ctx, c.Name); err != nil {
					outcome = o.keeperFailed(d.name, err)
				}
				out = append(out, keeperResult{d.name, outcome})
			}
			continue
		}
		var old *stack.ContainerSummary
		if there {
			old = &c
		}
		outcome, err := o.ensureKeeper(ctx, plans[i], old)
		if err != nil {
			outcome = o.keeperFailed(d.name, err)
		} else {
			o.emit("keeper", d.name, "done", d.name+" is ready")
		}
		out = append(out, keeperResult{d.name, outcome})
	}
	return out
}

func (o *orchestrator) removeKeeperContainer(ctx context.Context, container string) error {
	_ = o.engine.StopContainer(ctx, container)
	return ignoreMissing(o.engine.RemoveContainer(ctx, container))
}

func (o *orchestrator) pullIfMissing(ctx context.Context, image string) error {
	here, err := o.engine.ImageExists(ctx, image)
	if err != nil || here {
		return err
	}
	o.emit("pull", "", "running", "Downloading "+image)
	return o.engine.PullImage(ctx, image)
}

// ensureKeeper creates or starts one keeper. Its errors never contain the key.
func (o *orchestrator) ensureKeeper(ctx context.Context, plan keeperPlan, existing *stack.ContainerSummary) (keeperOutcome, error) {
	key, ok, err := stack.KeeperKey(o.secrets, plan.def.name)
	if err != nil {
		return "", err
	}
	if !ok {
		return "", fmt.Errorf("%s has no key", plan.def.name)
	}
	outcome, err := o.ensureKeeperWithKey(ctx, plan, existing, key)
	if err != nil {
		// Text only: a wrapped error would still hold the key.
		return "", errors.New(strings.ReplaceAll(err.Error(), key, "[redacted]"))
	}
	return outcome, nil
}

func (o *orchestrator) ensureKeeperWithKey(ctx context.Context, plan keeperPlan, existing *stack.ContainerSummary, key string) (keeperOutcome, error) {
	name, m := plan.def.name, o.manifest
	folder := func(err error) error { return fmt.Errorf("%s's folder: %w", name, err) }
	netCfg := o.networkConfig()
	net := stack.RuntimeLayout(netCfg, keeperNetworkVolume(name))
	spec := keeperSpec(m, plan, net)
	// The folder must exist before the engine mounts it.
	if err := prepareShareDir(plan.shareHost); err != nil {
		return "", folder(err)
	}
	// The tools may not be downloaded yet: the volume is made now (with our
	// labels), so the keeper starts, and finds the tools when they arrive.
	if plan.def.tools {
		if err := o.ensureVolume(ctx, m.Tools.Volume, "tools"); err != nil {
			return "", err
		}
	}

	if existing != nil && !needsRecreate(*existing, spec) {
		if keeperRuns(*existing) {
			return keeperUnchanged, nil
		}
		if err := o.giveShareDirToKeeper(ctx, name, plan.shareHost); err != nil {
			return "", folder(err)
		}
		o.emit("start", name, "running", "Starting "+name)
		// A keeper must never start without its key: the last run may have
		// stopped between creating the container and storing it.
		if err := o.storeKey(ctx, spec.Name, name, key); err != nil {
			return "", err
		}
		if err := o.engine.StartContainer(ctx, spec.Name); err != nil {
			return "", fmt.Errorf("%s did not start: %w", name, err)
		}
		return keeperStarted, nil
	}

	if err := o.pullIfMissing(ctx, spec.Image); err != nil {
		return "", err
	}
	if err := o.giveShareDirToKeeper(ctx, name, plan.shareHost); err != nil {
		return "", folder(err)
	}
	updater := m.Adjutant.ToolsUpdater.Reference()
	if net.Volume != "" {
		if err := o.pullIfMissing(ctx, updater); err != nil {
			return "", err
		}
	}
	o.emit("start", name, "running", "Starting "+name)
	if existing != nil {
		if err := o.removeKeeperContainer(ctx, spec.Name); err != nil {
			return "", err
		}
	}
	// The container is gone, so its own copy of the settings can be replaced.
	if _, err := stack.WriteRuntimeTo(ctx, o.engine, updater, netCfg, keeperNetworkVolume(name)); err != nil {
		return "", err
	}
	// Engines would create a missing volume without our labels.
	if err := o.ensureVolume(ctx, keeperStateVolume(name), name); err != nil {
		return "", err
	}
	if err := o.engine.CreateContainer(ctx, spec); err != nil {
		return "", err
	}
	// Before the first start: the key goes straight into the private volume.
	// Without it the new container must not stay behind: the next call would find
	// a matching container and only start it.
	if err := o.storeKey(ctx, spec.Name, name, key); err != nil {
		if o.removeKeeperContainer(ctx, spec.Name) != nil {
			slog.Warn("Local WorkFort: a new keeper container could not be removed", "keeper", name)
		}
		return "", err
	}
	if err := o.engine.StartContainer(ctx, spec.Name); err != nil {
		return "", fmt.Errorf("%s did not start: %w", name, err)
	}
	return keeperCreated, nil
}

func (o *orchestrator) ensureVolume(ctx context.Context, volume, service string) error {
	there, err := o.engine.VolumeExists(ctx, volume)
	if err != nil || there {
		return err
	}
	return o.engine.CreateVolume(ctx, volume, stack.Labels(stack.LabelService, service))
}

// storeKey puts the keeper's Hive key into its private state volume.
func (o *orchestrator) storeKey(ctx context.Context, container, name, key string) error {
	err := o.engine.UploadFiles(ctx, container, keeperStateDir, []stack.UploadFile{{
		Name: keeperTokenFileName, Data: []byte(key), Mode: 0o600, UID: stack.HelperUID, GID: stack.HelperUID,
	}})
	if err != nil {
		return fmt.Errorf("the key of %s could not be stored: %w", name, err)
	}
	return nil
}

// recreateKeepersForNetwork makes every keeper that has a container pick up
// changed proxy or certificate settings (to be called when the user saves them).
// The container is removed (its state volume stays); a keeper that was running
// is created and started again, one that was stopped is made at the next start.
// Nothing of the settings goes into a label: the container's fingerprint doesn't
// cover the files' contents, so this is explicit.
func (o *orchestrator) recreateKeepersForNetwork(ctx context.Context) []keeperResult {
	existing, err := o.containersByName(ctx)
	if err != nil {
		o.keeperFailed("", err)
		return nil
	}
	var out []keeperResult
	for _, plan := range o.activeKeepers() {
		name := plan.def.name
		c, there := existing[containerName(name)]
		if !there {
			continue
		}
		outcome := keeperRemoved
		err := o.removeKeeperContainer(ctx, c.Name)
		if err == nil && keeperRuns(c) {
			outcome, err = o.ensureKeeper(ctx, plan, nil)
		}
		if err != nil {
			outcome = o.keeperFailed(name, err)
		}
		out = append(out, keeperResult{name, outcome})
	}
	return out
}

// giveShareDirToKeeper gives the share folder to uid 1000 as the container sees
// it (the host ID differs on rootless Podman and with other users), with a
// one-off container. The mode is not touched. Only Linux hosts need this: Docker
// Desktop maps the owner of shared folders itself.
func (o *orchestrator) giveShareDirToKeeper(ctx context.Context, name, hostDir string) error {
	if runtime.GOOS != "linux" {
		return nil
	}
	image := o.manifest.Adjutant.ToolsUpdater.Reference()
	if err := o.pullIfMissing(ctx, image); err != nil {
		return err
	}
	owner := strconv.Itoa(stack.HelperUID) + ":" + strconv.Itoa(stack.HelperUID)
	if err := o.runAsRoot(ctx, image, []string{"chown", owner, "/target"}, hostDir, "giving the folder to the keeper"); err != nil {
		return fmt.Errorf("%w (%s)", err, name)
	}
	return nil
}

// runAsRoot runs command once in a short-lived container as 0:0, off our network
// and without raw-network capabilities, with hostDir at /target.
func (o *orchestrator) runAsRoot(ctx context.Context, image string, command []string, hostDir, what string) error {
	_ = o.engine.RemoveContainer(ctx, keeperPrepareContainer)
	spec := stack.NewContainerSpec(keeperPrepareContainer, image)
	spec.Labels = stack.Labels(stack.LabelService, "prepare")
	spec.CapDrop = []string{"NET_RAW", "NET_ADMIN"}
	spec.SecurityOpt = []string{"no-new-privileges"}
	spec.User = "0:0"
	spec.Entrypoint = command
	spec.Mounts = []stack.Mount{stack.SharedBindMount(hostDir, "/target", false)}
	if err := o.engine.CreateContainer(ctx, &spec); err != nil {
		return err
	}
	err := o.engine.StartContainer(ctx, spec.Name)
	var code int64
	if err == nil {
		code, err = o.engine.WaitContainer(ctx, spec.Name)
	}
	_ = o.engine.RemoveContainer(ctx, spec.Name)
	if err == nil && code != 0 {
		err = fmt.Errorf("%s failed (%d)", what, code)
	}
	return err
}

// removeKeeperDirs removes the keepers' share folders (local_reset). What the
// keeper wrote belongs to another user, so a real folder is emptied from a
// one-off container first (find -delete never follows links).
func (o *orchestrator) removeKeeperDirs(ctx context.Context) error {
	image := o.manifest.Adjutant.ToolsUpdater.Reference()
	haveImage := false
	if runtime.GOOS == "linux" {
		haveImage, _ = o.engine.ImageExists(ctx, image)
	}
	var failed []string
	for _, d := range keeperDefs {
		dir := o.paths.KeeperShareDir(d.name)
		if md, err := os.Lstat(dir); err == nil && md.IsDir() && haveImage {
			empty := []string{"find", "/target", "-mindepth", "1", "-delete"}
			if err := o.runAsRoot(ctx, image, empty, hostPath(dir), "emptying the folder"); err != nil {
				slog.Warn("Local WorkFort keeper folder", "keeper", d.name, "error", err)
			}
		}
		if err := removeShareDir(dir); err != nil {
			failed = append(failed, err.Error())
		}
	}
	if len(failed) > 0 {
		return fmt.Errorf("everything else was removed, but a keeper folder could not be: %s", strings.Join(failed, "; "))
	}
	return nil
}
