// SPDX-License-Identifier: Apache-2.0

package apps

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/local/stack"
)

// Vendor CLIs are never bundled: the adjutant-tools-updater image installs them
// into the tools volume when the user asks, off the `workfort-local` network and
// without raw-network capabilities. The updater downloads and checks them; the app
// only runs it, pinned by the stack manifest, and reads its result.

const (
	// UpdaterContainer runs the download.
	UpdaterContainer = "workfort-tools-updater"
	// ResultFile is what the updater leaves in the tools volume.
	ResultFile = "tools-updater-result.json"

	prepareContainer = "workfort-tools-prepare"
	statusContainer  = "workfort-tools-status"
	updaterService   = "tools-updater"
	// helperOwner is whom the updater, the keepers and the agents run as.
	helperOwner = "1000:1000"
)

var knownTools = []string{"claude", "claude-agent-acp", "agy", "copilot"}

var toolsByKind = map[string][]string{
	"claude":         {"claude", "claude-agent-acp"},
	"antigravity":    {"agy"},
	"github_copilot": {"copilot"},
}

var errDownloading = errors.New("the tools are already being downloaded")

// harden applies to every helper container.
func harden(spec *stack.ContainerSpec) {
	spec.Network = stack.NetworkAttach{}
	spec.CapDrop = []string{"NET_RAW", "NET_ADMIN"}
	spec.SecurityOpt = []string{"no-new-privileges"}
}

// normalizeTools checks and de-duplicates a tool list, keeping its order.
func normalizeTools(tools []string) ([]string, error) {
	var out []string
	for _, t := range tools {
		if t = strings.TrimSpace(t); t == "" {
			continue
		}
		if !slices.Contains(knownTools, t) {
			return nil, fmt.Errorf("unknown tool %s", t)
		}
		if !slices.Contains(out, t) {
			out = append(out, t)
		}
	}
	if len(out) == 0 {
		return nil, errors.New("choose at least one tool")
	}
	return out, nil
}

func updaterSpec(m *stack.Manifest, tools []string, net stack.NetworkRuntime) stack.ContainerSpec {
	spec := stack.NewContainerSpec(UpdaterContainer, m.Adjutant.ToolsUpdater.Reference())
	spec.Labels = stack.Labels(stack.LabelService, updaterService)
	harden(&spec)
	spec.Env = []stack.EnvVar{
		{Name: "TOOLS_ENABLED", Value: strings.Join(tools, ",")},
		{Name: "UPDATE_INTERVAL", Value: "0"},
		{Name: "TOOLS_KEEP_VERSIONS", Value: strconv.FormatUint(uint64(m.Tools.KeepVersions), 10)},
		{Name: "ADJUTANT_TOOLS_DIR", Value: m.Tools.Mount},
	}
	spec.Mounts = []stack.Mount{stack.VolumeMount(m.Tools.Volume, m.Tools.Mount, false)}
	net.Apply(&spec)
	return spec
}

// discard removes a helper container, also when the caller has given up.
func discard(ctx context.Context, engine stack.Engine, container string) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
	defer cancel()
	_ = engine.RemoveContainer(ctx, container)
}

// runToEnd starts a container and returns its exit code.
func runToEnd(ctx context.Context, engine stack.Engine, container string) (int64, error) {
	if err := engine.StartContainer(ctx, container); err != nil {
		return 0, err
	}
	return engine.WaitContainer(ctx, container)
}

// runAsRoot runs command once in a short-lived container as 0:0 with mount
// mounted at /target.
func runAsRoot(ctx context.Context, engine stack.Engine, container, image string, command []string, mount stack.Mount, what string) error {
	discard(ctx, engine, container)
	spec := stack.NewContainerSpec(container, image)
	spec.Labels = stack.Labels(stack.LabelService, "prepare")
	harden(&spec)
	spec.User = "0:0"
	spec.Entrypoint = command
	spec.Mounts = []stack.Mount{mount}
	if err := engine.CreateContainer(ctx, &spec); err != nil {
		return err
	}
	defer discard(ctx, engine, container)
	code, err := runToEnd(ctx, engine, container)
	if err != nil {
		return err
	}
	if code != 0 {
		return fmt.Errorf("%s failed (%d)", what, code)
	}
	return nil
}

// ChownVolume gives a volume and everything in it to uid 1000. A new volume
// belongs to root, and so does what an engine copies into it from the image of the
// first container that mounts it. Links are not followed.
func ChownVolume(ctx context.Context, engine stack.Engine, container, image, volume string) error {
	return runAsRoot(ctx, engine, container, image, []string{"chown", "-hR", helperOwner, "/target"},
		stack.VolumeMount(volume, "/target", false), "preparing "+volume)
}

// ChownBind gives a host folder to uid 1000 as the container sees it (the host ID
// differs on rootless Podman and with other users). The mode is not touched.
func ChownBind(ctx context.Context, engine stack.Engine, container, image, hostDir string) error {
	return runAsRoot(ctx, engine, container, image, []string{"chown", helperOwner, "/target"},
		stack.SharedBindMount(hostDir, "/target", false), "giving the folder to the keeper")
}

// EmptyBind empties a host folder as root, in a container. Symbolic links inside
// go, their targets stay (`find -delete` never follows them).
func EmptyBind(ctx context.Context, engine stack.Engine, container, image, hostDir string) error {
	return runAsRoot(ctx, engine, container, image, []string{"find", "/target", "-mindepth", "1", "-delete"},
		stack.SharedBindMount(hostDir, "/target", false), "emptying the folder")
}

// updaterResult is the updater's result file.
type updaterResult struct {
	FinishedAt *string `json:"finished_at"`
	Tools      []struct {
		Name    string  `json:"name"`
		State   string  `json:"state"`
		Version *string `json:"version"`
		Reason  *string `json:"reason"`
	} `json:"tools"`
}

// Kinds of [ToolError].
const (
	toolProxyInvalid     = "proxy_settings_invalid"
	toolCertsInvalid     = "extra_certificates_invalid"
	toolProxyUnreachable = "proxy_unreachable"
	toolCertUntrusted    = "certificate_untrusted"
	// toolInterrupted: the run stopped before it finished.
	toolInterrupted = "interrupted"
	// toolFailed is any other fixed reason.
	toolFailed = "failed"
)

// ToolError is what went wrong, with a recovery the page can offer.
type ToolError struct {
	Kind string `json:"kind"`
	// Reason is set for `failed` only.
	Reason *string `json:"reason,omitempty"`
}

func failedTool(reason string) *ToolError { return &ToolError{Kind: toolFailed, Reason: &reason} }

// toolErrorOf maps the updater's fixed reasons.
func toolErrorOf(reason string) *ToolError {
	switch reason = strings.TrimSpace(reason); reason {
	case "the proxy settings are missing or not valid":
		return &ToolError{Kind: toolProxyInvalid}
	case "the extra certificates are missing or not valid":
		return &ToolError{Kind: toolCertsInvalid}
	case "the proxy could not be reached or refused the connection":
		return &ToolError{Kind: toolProxyUnreachable}
	case "a certificate is not trusted; the company's certificates may be missing":
		return &ToolError{Kind: toolCertUntrusted}
	}
	return failedTool(reason)
}

// networkRelated: fixing it means changing the proxy or certificate settings.
func (e *ToolError) networkRelated() bool { return e.Kind != toolInterrupted && e.Kind != toolFailed }

func (e *ToolError) recovery() string {
	switch e.Kind {
	case toolProxyInvalid:
		return "Check the proxy address, user name and password in the network settings."
	case toolCertsInvalid:
		return "Check the extra certificates in the network settings: they must be PEM certificates."
	case toolProxyUnreachable:
		return "The proxy could not be reached or refused the connection. Check its address and password, or ask your IT team whether it allows these downloads."
	case toolCertUntrusted:
		return "A certificate was not trusted. Your network probably inspects TLS traffic: add your company's root certificates in the network settings."
	case toolInterrupted:
		return "The download was interrupted. Try again."
	}
	return "Try again. The tool log has the details."
}

// ToolReport is what became of one tool.
type ToolReport struct {
	Name     string     `json:"name"`
	State    string     `json:"state"`
	Version  *string    `json:"version"`
	OK       bool       `json:"ok"`
	Error    *ToolError `json:"error,omitempty"`
	Recovery string     `json:"recovery,omitempty"`
}

// ToolsOutcome is the result of a run of the updater.
type ToolsOutcome struct {
	OK          bool         `json:"ok"`
	Interrupted bool         `json:"interrupted"`
	FinishedAt  *string      `json:"finished_at"`
	Tools       []ToolReport `json:"tools"`
	// NetworkProblem: at least one failure needs the network settings changed.
	NetworkProblem bool `json:"network_problem"`
}

// interpretResult maps a result file to per-tool outcomes. only limits the report
// to the tools that were asked for: the file lists every tool the updater knows.
func interpretResult(data []byte, only []string) (*ToolsOutcome, error) {
	var result updaterResult
	if err := json.Unmarshal(data, &result); err != nil {
		return nil, fmt.Errorf("invalid %s: %w", ResultFile, err)
	}
	out := &ToolsOutcome{Interrupted: result.FinishedAt == nil, FinishedAt: result.FinishedAt, Tools: []ToolReport{}}
	out.OK = !out.Interrupted
	for _, t := range result.Tools {
		if only != nil && !slices.Contains(only, t.Name) || only == nil && t.State == "skipped" {
			continue
		}
		r := ToolReport{Name: t.Name, State: t.State, Version: t.Version}
		switch t.State {
		case "installed", "updated", "unchanged":
		case "failed":
			why := ""
			if t.Reason != nil {
				why = *t.Reason
			}
			r.Error = toolErrorOf(why)
		case "skipped":
			why := "skipped"
			if t.Reason != nil {
				why = *t.Reason
			}
			r.Error = failedTool(why)
		default:
			// Pending or running in a finished file, or an interrupted run.
			r.Error = &ToolError{Kind: toolInterrupted}
		}
		if r.OK = r.Error == nil; !r.OK {
			r.Recovery = r.Error.recovery()
			out.OK = false
			out.NetworkProblem = out.NetworkProblem || r.Error.networkRelated()
		}
		out.Tools = append(out.Tools, r)
	}
	return out, nil
}

// updating holds the volumes that an updater of this process runs on.
var updating sync.Map

// holdVolume keeps other updaters off volume until release is called.
func holdVolume(volume string) (release func(), err error) {
	if _, busy := updating.LoadOrStore(volume, true); busy {
		return nil, errDownloading
	}
	return func() { updating.Delete(volume) }, nil
}

func updaterRuns(ctx context.Context, engine stack.Engine) (bool, error) {
	list, err := engine.ListContainers(ctx, stack.LabelService, updaterService)
	return slices.ContainsFunc(list, func(c stack.ContainerSummary) bool { return c.State == "running" }), err
}

// ToolsRun is the answer of local_download_tools.
type ToolsRun struct {
	ExitCode int64         `json:"exit_code"`
	Outcome  *ToolsOutcome `json:"outcome"`
	// LogTail is the end of the updater's log when the run failed. The updater
	// never writes proxy passwords there.
	LogTail *string `json:"log_tail"`
}

// DownloadTools runs the updater once for tools and reports the result.
func DownloadTools(ctx context.Context, engine stack.Engine, m *stack.Manifest, tools []string, net stack.NetworkRuntime) (*ToolsRun, error) {
	tools, err := normalizeTools(tools)
	if err != nil {
		return nil, err
	}
	release, err := holdVolume(m.Tools.Volume)
	if err != nil {
		return nil, err
	}
	defer release()
	// An updater left running by an earlier app session holds the volume too.
	busy, err := updaterRuns(ctx, engine)
	if err != nil {
		return nil, err
	}
	if busy {
		return nil, errDownloading
	}
	image := m.Adjutant.ToolsUpdater.Reference()
	if exists, err := engine.ImageExists(ctx, image); err != nil {
		return nil, err
	} else if !exists {
		if err := engine.PullImage(ctx, image); err != nil {
			return nil, err
		}
	}
	if exists, err := engine.VolumeExists(ctx, m.Tools.Volume); err != nil {
		return nil, err
	} else if !exists {
		if err := engine.CreateVolume(ctx, m.Tools.Volume, stack.Labels(stack.LabelService, "tools")); err != nil {
			return nil, err
		}
	}
	if err := ChownVolume(ctx, engine, prepareContainer, image, m.Tools.Volume); err != nil {
		return nil, err
	}

	if err := ignoreMissing(engine.RemoveContainer(ctx, UpdaterContainer)); err != nil {
		return nil, err
	}
	spec := updaterSpec(m, tools, net)
	if err := engine.CreateContainer(ctx, &spec); err != nil {
		return nil, err
	}
	defer discard(ctx, engine, UpdaterContainer)
	run := &ToolsRun{}
	if run.ExitCode, err = runToEnd(ctx, engine, UpdaterContainer); err != nil {
		return nil, err
	}
	if run.Outcome, err = readOutcome(ctx, engine, UpdaterContainer, m, tools); err != nil {
		return nil, err
	}
	if run.ExitCode != 0 || run.Outcome == nil || !run.Outcome.OK {
		if text, err := engine.Logs(ctx, UpdaterContainer, 30); err == nil {
			run.LogTail = &text
		}
	}
	return run, nil
}

// readOutcome reads the result file through a container that mounts the tools
// volume; nil when there is none.
func readOutcome(ctx context.Context, engine stack.Engine, container string, m *stack.Manifest, only []string) (*ToolsOutcome, error) {
	data, err := engine.ReadFile(ctx, container, m.Tools.Mount+"/"+ResultFile)
	if err != nil {
		return nil, ignoreMissing(err)
	}
	return interpretResult(data, only)
}

// ToolsStatus is the answer of local_tools_status.
type ToolsStatus struct {
	Running bool          `json:"running"`
	Last    *ToolsOutcome `json:"last"`
}

// ReadToolsStatus reads the last result from the tools volume without running the
// updater.
func ReadToolsStatus(ctx context.Context, engine stack.Engine, m *stack.Manifest) (*ToolsStatus, error) {
	running, err := updaterRuns(ctx, engine)
	if err != nil {
		return nil, err
	}
	status := &ToolsStatus{Running: running}
	if exists, err := engine.VolumeExists(ctx, m.Tools.Volume); err != nil || !exists {
		return status, err
	}
	image := m.Adjutant.ToolsUpdater.Reference()
	exists, err := engine.ImageExists(ctx, image)
	if err != nil {
		return nil, err
	}
	if !exists {
		// The file is read without starting the helper, so an earlier updater
		// version will do. Never pull just to look.
		images, err := engine.ListImages(ctx, stack.ImageRepo(image))
		if err != nil || len(images) == 0 {
			return status, err
		}
		image = images[0].ID
	}
	discard(ctx, engine, statusContainer)
	spec := stack.NewContainerSpec(statusContainer, image)
	spec.Labels = stack.Labels(stack.LabelService, "tools-status")
	harden(&spec)
	spec.Entrypoint = []string{"true"}
	spec.Mounts = []stack.Mount{stack.VolumeMount(m.Tools.Volume, m.Tools.Mount, true)}
	if err := engine.CreateContainer(ctx, &spec); err != nil {
		return nil, err
	}
	defer discard(ctx, engine, statusContainer)
	status.Last, err = readOutcome(ctx, engine, statusContainer, m, nil)
	return status, err
}
