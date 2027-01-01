// SPDX-License-Identifier: Apache-2.0

package local

import (
	"context"
	"errors"
	"fmt"
	"hash/fnv"
	"log/slog"
	"slices"
	"strings"

	"github.com/Work-Fort/Scope/go/scope/internal/local/stack"
)

// The app is the version authority for the Local WorkFort: the service
// containers, the Adjutant worker runtime images Flow starts agents from, and
// the agent tools in the tools volume. The target is the manifest this build
// pins, optionally overlaid with newer compatible digest-pinned images from an
// update channel.
//
// Nothing is recreated behind the user's back: inspect only compares, and apply
// runs when the user clicks "Update containers". Named volumes are never
// touched, so all data stays.

const (
	// workerLabel: Flow labels every agent worker with its work item.
	workerLabel = "dev.workfort.wi"
	// agentLabel: Flow labels every persistent agent's container with the agent's Hive ID.
	agentLabel = "dev.workfort.agent"

	toolsID        = "workfort-tools"
	toolsUpdaterID = "adjutant-tools-updater"

	kindService = "service"
	kindRuntime = "worker_runtime"
	kindTools   = "tools"
)

// runtimeIDs are the worker runtime images Flow starts agents from.
var runtimeIDs = []string{"adjutant-acp", "adjutant-native"}

// VersionRef is a version and, when known, its registry digest (sha256:…, else
// the local image ID).
type VersionRef struct {
	Version *string `json:"version"`
	Digest  *string `json:"digest"`
}

// ComponentUpdate compares one part of the stack with its target.
type ComponentUpdate struct {
	// ID: pylon, …, adjutant-acp, adjutant-native, workfort-tools.
	ID    string `json:"id"`
	Kind  string `json:"kind"`
	Label string `json:"label"`
	// Current is what runs (services) or is downloaded (runtimes, tools); nil if nothing.
	Current *VersionRef `json:"current"`
	Target  VersionRef  `json:"target"`
	Pending bool        `json:"pending"`
	// Reason it is pending: new_version, new_image, settings_changed, missing,
	// not_downloaded, new_updater, last_update_failed.
	Reason string `json:"reason,omitempty"`
}

// ActiveWorker is an agent worker that runs right now.
type ActiveWorker struct {
	Name     string  `json:"name"`
	WorkItem *string `json:"work_item"`
	Image    string  `json:"image"`
}

// ChannelReport is what the update channel contributed to the target.
type ChannelReport struct {
	// Applied are the components whose target comes from the channel.
	Applied []string `json:"applied"`
	// Error: the channel could not be read (the pinned versions stay the target).
	Error *string `json:"error"`
}

// StackUpdates answers get_local_stack_updates.
type StackUpdates struct {
	Initialized bool `json:"initialized"`
	// Pending: at least one component is.
	Pending    bool              `json:"pending"`
	Components []ComponentUpdate `json:"components"`
	// ActiveWorkers run right now (an update interrupts them).
	ActiveWorkers []ActiveWorker `json:"active_workers"`
	Channel       ChannelReport  `json:"channel"`
	// Fingerprint identifies this set of pending targets (the banner is dismissed per set).
	Fingerprint *string `json:"fingerprint"`
	CheckedAt   string  `json:"checked_at"`
}

func notInitializedUpdates() *StackUpdates {
	return &StackUpdates{
		Components: []ComponentUpdate{}, ActiveWorkers: []ActiveWorker{},
		Channel: ChannelReport{Applied: []string{}}, CheckedAt: timestamp(),
	}
}

func (u *StackUpdates) component(id string) *ComponentUpdate {
	for i := range u.Components {
		if u.Components[i].ID == id {
			return &u.Components[i]
		}
	}
	return nil
}

func (u *StackUpdates) isPending(id string) bool {
	c := u.component(id)
	return c != nil && c.Pending
}

const (
	// applyUpToDate: everything was already current; nothing changed.
	applyUpToDate = "up_to_date"
	// applyNeedsConfirmation: agent workers are running: confirm or wait.
	applyNeedsConfirmation = "needs_confirmation"
	applyUpdated           = "updated"
)

// ApplyOutcome answers apply_local_stack_updates.
type ApplyOutcome struct {
	Status string `json:"status"`
	// Updated components.
	Updated []string `json:"updated"`
	// Warnings are steps that failed without stopping the update.
	Warnings []string `json:"warnings"`
	// Updates is the state after the run.
	Updates *StackUpdates `json:"updates"`
}

// Tool is an agent tool as the last run of the tools updater left it.
type Tool struct {
	Name    string
	Version *string
	OK      bool
}

// helpers are what an update needs from the parts that look after the agent
// tools and the persistent agents. See Options.
type helpers struct {
	readTools     func(ctx context.Context, engine stack.Engine, m *stack.Manifest) (tools []Tool, ok bool, err error)
	downloadTools func(ctx context.Context, engine stack.Engine, m *stack.Manifest, tools []string, net stack.NetworkRuntime) (exitCode int64, ok bool, err error)
	restartAgent  func(ctx context.Context, agent string) (asleep bool, warning string)
}

var componentLabels = map[string]string{
	"pylon":           "Gateway",
	"sharkfin":        "Chat",
	"hive":            "Teams",
	"flow":            "Workflows",
	"combine":         "Assets",
	"adjutant-acp":    "Agent runtime (ACP)",
	"adjutant-native": "Agent runtime (native)",
	"auth-keeper":     "Sign-in keeper",
	"login-keeper":    "Login keeper",
	toolsID:           "Agent tools",
}

func componentLabel(id string) string {
	if l, ok := componentLabels[id]; ok {
		return l
	}
	return id
}

func workersText(n int) string {
	if n == 1 {
		return "1 agent is"
	}
	return fmt.Sprintf("%d agents are", n)
}

// optional is nil for "".
func optional(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func digestIn(ref string) string {
	_, digest, _ := strings.Cut(ref, "@")
	return digest
}

// digestOf is the registry digest of the local image id in repo, else id; nil
// without an image.
func (o *orchestrator) digestOf(ctx context.Context, repo, id string) *string {
	if id == "" {
		return nil
	}
	images, err := o.engine.ListImages(ctx, repo)
	if err != nil {
		return nil
	}
	for _, i := range images {
		if i.ID != id {
			continue
		}
		for _, d := range i.RepoDigests {
			if stack.ImageRepo(d) == repo && digestIn(d) != "" {
				return ptr(digestIn(d))
			}
		}
		break
	}
	return &id
}

// targetOf is the version of a pinned image, and its local ID ("" when it isn't here).
func (o *orchestrator) targetOf(ctx context.Context, r stack.ImageRef) (VersionRef, string, error) {
	id, err := o.engine.ImageID(ctx, r.Reference())
	if err != nil {
		return VersionRef{}, "", err
	}
	v := VersionRef{Version: optional(stack.ImageVersion(r.Image))}
	if strings.TrimSpace(deref(r.Digest)) != "" {
		v.Digest = r.Digest
	} else {
		v.Digest = o.digestOf(ctx, stack.ImageRepo(r.Image), id)
	}
	return v, id, nil
}

// effectiveManifest is the manifest the stack runs: this build's pins with the
// channel applied by the last stack update (checked again, so a newer app
// release wins).
func effectiveManifest(base *stack.Manifest, paths stack.LocalPaths) *stack.Manifest {
	var channel stack.ChannelManifest
	found, err := paths.Read(paths.StackChannel(), &channel)
	if err != nil {
		slog.Warn("Local WorkFort update channel", "error", err)
	}
	if err != nil || !found {
		return base
	}
	m, _ := base.WithChannel(&channel)
	return m
}

// activeWorkers are the running agent workers and persistent agents.
func activeWorkers(m *stack.Manifest, all map[string]stack.ContainerSummary) []ActiveWorker {
	var runtimes, ours []string
	for _, id := range runtimeIDs {
		if r, ok := m.ComponentImage(id); ok {
			runtimes = append(runtimes, stack.ImageRepo(r.Image))
		}
		// What an earlier release started may still run.
		runtimes = append(runtimes, stack.FormerRepos(id)...)
	}
	for _, s := range stack.Services {
		ours = append(ours, containerName(s))
	}
	// The keepers run an Adjutant image too, but they are no agent workers.
	for _, d := range keeperDefs {
		ours = append(ours, containerName(d.name))
	}
	out := []ActiveWorker{}
	for _, c := range inOrder(all) {
		if c.State != "running" || slices.Contains(ours, c.Name) {
			continue
		}
		item, worker := c.Labels[workerLabel]
		_, agent := c.Labels[agentLabel]
		if !worker && !agent && !slices.Contains(runtimes, stack.ImageRepo(c.Image)) {
			continue
		}
		w := ActiveWorker{Name: c.Name, Image: c.Image}
		if worker {
			w.WorkItem = &item
		}
		out = append(out, w)
	}
	return out
}

// inspectContainer compares the container of a service or keeper with its target.
// gamesSetup: the update also prepares it for games.
func (o *orchestrator) inspectContainer(ctx context.Context, id string, image stack.ImageRef, spec *stack.ContainerSpec,
	all map[string]stack.ContainerSummary, gamesSetup bool) (ComponentUpdate, error) {
	u := ComponentUpdate{ID: id, Kind: kindService, Label: componentLabel(id)}
	target, targetID, err := o.targetOf(ctx, image)
	if err != nil {
		return u, err
	}
	u.Target = target
	c, there := all[spec.Name]
	if there {
		version, ok := c.Labels[stack.LabelVersion]
		if !ok {
			version = stack.ImageVersion(c.Image)
		}
		u.Current = &VersionRef{Version: optional(version), Digest: o.digestOf(ctx, stack.ImageRepo(image.Image), c.ImageID)}
	}
	switch {
	case !there:
		u.Reason = "missing"
	case c.Image != spec.Image && deref(u.Current.Version) == deref(target.Version):
		u.Reason = "new_image"
	case c.Image != spec.Image:
		u.Reason = "new_version"
	case needsRecreate(c, spec) || gamesSetup:
		u.Reason = "settings_changed"
	case c.ImageID != "" && targetID != "" && c.ImageID != targetID:
		u.Reason = "new_image"
	}
	u.Pending = u.Reason != ""
	return u, nil
}

// inspectRuntime compares what Flow would start today with the target.
func (o *orchestrator) inspectRuntime(ctx context.Context, id string) (ComponentUpdate, error) {
	u := ComponentUpdate{ID: id, Kind: kindRuntime, Label: componentLabel(id)}
	r, ok := o.manifest.ComponentImage(id)
	if !ok {
		return u, fmt.Errorf("manifest: %s", id)
	}
	target, targetID, err := o.targetOf(ctx, r)
	if err != nil {
		return u, err
	}
	u.Target = target
	repo := stack.ImageRepo(r.Image)
	images, err := o.engine.ListImages(ctx, repo)
	if err != nil {
		return u, err
	}
	for _, former := range stack.FormerRepos(id) {
		if former == repo {
			continue
		}
		more, err := o.engine.ListImages(ctx, former)
		if err != nil {
			return u, err
		}
		images = append(images, more...)
	}
	// The target if it is here, else the newest version that is.
	if targetID != "" {
		u.Current = &target
		return u, nil
	}
	u.Pending, u.Reason = true, "not_downloaded"
	if len(images) == 0 {
		return u, nil
	}
	u.Reason = "new_version"
	// Pulled by digest only: no tag to show.
	newest, tag := images[0], ""
	for _, i := range images {
		for _, t := range i.RepoTags {
			if v := stack.ImageVersion(t); v != "" && (tag == "" || !olderTag(v, tag)) {
				newest, tag = i, v
			}
		}
	}
	u.Current = &VersionRef{Version: optional(tag), Digest: &newest.ID}
	for _, d := range newest.RepoDigests {
		if digestIn(d) != "" {
			u.Current.Digest = ptr(digestIn(d))
			break
		}
	}
	return u, nil
}

// olderTag: a tag that is no version is older than every version.
func olderTag(a, b string) bool {
	x, okX := stack.ParseVersion(a)
	y, okY := stack.ParseVersion(b)
	if !okX || !okY {
		return !okX && okY
	}
	return x.Compare(y) < 0
}

// installedTools are the tools that the updater installed and keeps current.
func installedTools(tools []Tool) []string {
	var out []string
	for _, t := range tools {
		if t.OK || t.Version != nil {
			out = append(out, t.Name)
		}
	}
	return out
}

func (o *orchestrator) inspectTools(ctx context.Context, h helpers) ComponentUpdate {
	updater := o.manifest.Adjutant.ToolsUpdater
	u := ComponentUpdate{
		ID: toolsID, Kind: kindTools, Label: componentLabel(toolsID),
		Target: VersionRef{Version: optional(stack.ImageVersion(updater.Image)), Digest: updater.Digest},
	}
	tools, ok, err := h.readTools(ctx, o.engine, o.manifest)
	if err != nil {
		slog.Warn("Local WorkFort tools status", "error", err)
		return u
	}
	installed := installedTools(tools)
	if len(installed) == 0 {
		return u
	}
	var versions []string
	for _, t := range tools {
		if !slices.Contains(installed, t.Name) {
			continue
		}
		v := t.Name
		if t.Version != nil {
			v += " " + *t.Version
		}
		versions = append(versions, v)
	}
	u.Current = &VersionRef{Version: ptr(strings.Join(versions, ", "))}
	if here, err := o.engine.ImageExists(ctx, updater.Reference()); err != nil || !here {
		u.Reason = "new_updater"
	} else if !ok {
		u.Reason = "last_update_failed"
	}
	u.Pending = u.Reason != ""
	return u
}

// inspect compares what runs with the target manifest. Read-only.
func (o *orchestrator) inspect(ctx context.Context, h helpers, channel ChannelReport) (*StackUpdates, error) {
	cfg, err := o.requireConfig()
	if errors.Is(err, errNotInitialized) {
		return notInitializedUpdates(), nil
	}
	if err != nil {
		return nil, err
	}
	m := o.manifest
	all, err := o.containersByName(ctx)
	if err != nil {
		return nil, err
	}
	opts := o.serviceOptions(cfg, false)
	gamesSetup := o.needsGamesSetup(cfg)
	out := &StackUpdates{Initialized: true, ActiveWorkers: activeWorkers(m, all), Channel: channel}

	for _, name := range stack.Services {
		s := svc(m, name)
		image := stack.ImageRef{Image: s.Image, Digest: s.Digest}
		spec := serviceSpec(m, name, hostPorts{cfg.PortBase}, opts)
		u, err := o.inspectContainer(ctx, name, image, spec, all, gamesSetup && (name == "pylon" || name == "combine"))
		if err != nil {
			return nil, err
		}
		out.Components = append(out.Components, u)
	}
	// A keeper that runs (switch on, key here) is updated with the services.
	netCfg := o.networkConfig()
	for _, plan := range opts.keepers {
		name := plan.def.name
		spec := keeperSpec(m, plan, stack.RuntimeLayout(netCfg, keeperNetworkVolume(name)))
		u, err := o.inspectContainer(ctx, name, plan.def.image(m), spec, all, false)
		if err != nil {
			return nil, err
		}
		out.Components = append(out.Components, u)
	}
	for _, id := range runtimeIDs {
		u, err := o.inspectRuntime(ctx, id)
		if err != nil {
			return nil, err
		}
		out.Components = append(out.Components, u)
	}
	out.Components = append(out.Components, o.inspectTools(ctx, h))

	var targets []string
	for _, c := range out.Components {
		if c.Pending {
			targets = append(targets, c.ID+"="+deref(c.Target.Version)+"@"+deref(c.Target.Digest))
		}
	}
	if len(targets) > 0 {
		sum := fnv.New64a()
		sum.Write([]byte(strings.Join(targets, ";")))
		out.Pending, out.Fingerprint = true, ptr(fmt.Sprintf("%016x", sum.Sum64()))
	}
	out.CheckedAt = timestamp()
	return out, nil
}

// imagesToPull are the images an update pulls, in order: changed services, then
// the worker runtimes and the tools updater.
func imagesToPull(m *stack.Manifest, before *StackUpdates) []string {
	var out []string
	add := func(id string, r stack.ImageRef) {
		if before.isPending(id) && !slices.Contains(out, r.Reference()) {
			out = append(out, r.Reference())
		}
	}
	component := func(id string) {
		if r, ok := m.ComponentImage(id); ok {
			add(id, r)
		}
	}
	for _, name := range stack.Services {
		component(name)
	}
	for _, d := range keeperDefs {
		add(d.name, d.image(m))
	}
	for _, id := range runtimeIDs {
		component(id)
	}
	add(toolsID, m.Adjutant.ToolsUpdater)
	return out
}

// apply runs the update: worker check, pulls, tools, recreate, health, agents,
// prune. Progress goes to local://update-progress.
func (o *orchestrator) apply(ctx context.Context, h helpers, net stack.NetworkRuntime, allowActiveWorkers bool, channel ChannelReport) (*ApplyOutcome, error) {
	m := o.manifest
	o.emit("check", "", "running", "Checking for updates")
	before, err := o.inspect(ctx, h, channel)
	if err != nil {
		return nil, err
	}
	if !before.Initialized {
		return nil, o.fail("check", "", errNotInitialized)
	}
	if !before.Pending {
		o.emit("done", "", "done", "Local WorkFort is up to date")
		return &ApplyOutcome{Status: applyUpToDate, Updated: []string{}, Warnings: []string{}, Updates: before}, nil
	}
	o.emit("check", "", "done", "Updates found")

	switch n := len(before.ActiveWorkers); {
	case n == 0:
		o.emit("workers", "", "done", "No agent workers are running")
	case !allowActiveWorkers:
		o.emit("workers", "", "waiting", workersText(n)+" running; confirm to update anyway, or wait")
		return &ApplyOutcome{Status: applyNeedsConfirmation, Updated: []string{}, Warnings: []string{}, Updates: before}, nil
	default:
		o.emit("workers", "", "done", "Updating although "+workersText(n)+" running")
	}

	// 1. Pull (the engine picks this host's platform of a multi-arch image).
	for _, image := range imagesToPull(m, before) {
		o.emit("pull", "", "running", "Downloading "+image)
		if err := o.engine.PullImage(ctx, image); err != nil {
			return nil, o.fail("pull", "", err)
		}
	}
	o.emit("pull", "", "done", "Images downloaded")

	updated, warnings := []string{}, []string{}
	for _, id := range runtimeIDs {
		if before.isPending(id) {
			updated = append(updated, id)
		}
	}
	warn := func(step, service, msg string) {
		o.emit(step, service, "error", msg)
		warnings = append(warnings, msg)
	}

	// 2. Agent tools: one updater run keeps the volume current.
	tools, _, err := h.readTools(ctx, o.engine, m)
	if installed := installedTools(tools); err != nil || len(installed) == 0 {
		o.emit("tools", toolsID, "done", "No agent tools installed")
	} else {
		o.emit("tools", toolsID, "running", "Updating "+strings.Join(installed, ", "))
		code, ok, err := h.downloadTools(ctx, o.engine, m, installed, net)
		switch {
		case err != nil:
			warn("tools", toolsID, fmt.Sprintf("The agent tools could not be updated: %v", err))
		case code != 0 || !ok:
			warn("tools", toolsID, fmt.Sprintf("The agent tools could not be updated (exit %d)", code))
		default:
			o.emit("tools", toolsID, "done", "Agent tools are current")
			updated = append(updated, toolsID)
		}
	}

	// 3 and 4. Services and their health.
	services, err := o.updateServices(ctx, before)
	if err != nil {
		return nil, err
	}
	updated = append(updated, services...)

	// 4b. The keepers, after Hive: a changed image or setting recreates the
	// container (its volumes stay); one that fails is a warning, not the end.
	for _, k := range o.reconcileKeepers(ctx) {
		switch k.outcome {
		case keeperCreated, keeperStarted:
			updated = append(updated, k.name)
		case keeperFailed:
			warnings = append(warnings, "The sign-in keeper "+k.name+" could not be updated")
		}
	}

	// 4c. Persistent agents, once Flow and Hive run the new versions, and before
	// the prune, which can't remove an image that a container uses.
	agents, err := o.outdatedAgents(ctx)
	if err != nil {
		return nil, err
	}
	for _, agent := range agents {
		o.emit("agents", agent, "running", "Restarting "+agent)
		switch asleep, warning := h.restartAgent(ctx, agent); {
		case warning != "":
			warn("agents", agent, warning)
		case asleep:
			o.emit("agents", agent, "done", agent+" is asleep and gets the new version when it wakes")
		default:
			o.emit("agents", agent, "done", agent+" runs the new version")
		}
	}

	// 5. Prune superseded images of our repositories that nothing uses. Images a
	// container still uses are refused by the engine.
	o.emit("prune", "", "running", "Removing superseded images")
	if n, err := o.pruneSuperseded(ctx); err != nil {
		warn("prune", "", fmt.Sprintf("Old images could not be removed: %v", err))
	} else {
		o.emit("prune", "", "done", fmt.Sprintf("Removed %d superseded image(s)", n))
	}

	after, err := o.inspect(ctx, h, channel)
	if err != nil {
		return nil, err
	}
	o.emit("done", "", "done", "Local WorkFort is up to date")
	return &ApplyOutcome{Status: applyUpdated, Updated: updated, Warnings: warnings, Updates: after}, nil
}

// updateServices recreates the changed services in start order (Pylon first:
// everyone checks tokens against it) and waits until they are healthy. Only
// containers go; named volumes stay.
func (o *orchestrator) updateServices(ctx context.Context, before *StackUpdates) ([]string, error) {
	cfg, err := o.requireConfig()
	if err != nil {
		return nil, err
	}
	ports := hostPorts{cfg.PortBase}
	gamesSetup := o.needsGamesSetup(cfg)
	if gamesSetup || before.isPending("pylon") {
		if cfg, err = o.reserveGamePort(ctx, cfg); err != nil {
			return nil, err
		}
	}
	if gamesSetup {
		if err := o.beginGamesSetup(ctx, cfg); err != nil {
			return nil, err
		}
	}
	opts := o.serviceOptions(cfg, false)
	opts.combineSeed = gamesSetup
	var updated []string
	for _, name := range stack.Services {
		if !before.isPending(name) {
			continue
		}
		o.emit("recreate", name, "running", "Updating "+componentLabel(name))
		if err := o.recreate(ctx, serviceSpec(o.manifest, name, ports, opts)); err != nil {
			return nil, err
		}
		o.emit("recreate", name, "done", componentLabel(name)+" updated")
		updated = append(updated, name)
	}
	if len(updated) > 0 {
		if err := o.waitHealthy(ctx, ports); err != nil {
			return nil, err
		}
	}
	if gamesSetup {
		if err := o.finishGamesSetup(ctx, cfg); err != nil {
			return nil, err
		}
	}
	return updated, nil
}

// outdatedAgents are the IDs of the running agents whose container isn't on an
// image of the manifest.
func (o *orchestrator) outdatedAgents(ctx context.Context) ([]string, error) {
	all, err := o.containersByName(ctx)
	if err != nil {
		return nil, err
	}
	var references, ids []string
	for _, id := range runtimeIDs {
		r, ok := o.manifest.ComponentImage(id)
		if !ok {
			continue
		}
		have, err := o.engine.ImageID(ctx, r.Reference())
		if err != nil {
			return nil, err
		}
		if have != "" {
			ids = append(ids, have)
		}
		references = append(references, r.Reference())
	}
	var out []string
	for _, c := range inOrder(all) {
		current := slices.Contains(ids, c.ImageID)
		if c.ImageID == "" {
			current = slices.Contains(references, c.Image)
		}
		if agent, ok := c.Labels[agentLabel]; ok && c.State == "running" && !current {
			out = append(out, agent)
		}
	}
	return out, nil
}

// pruneSuperseded removes images of the stack's repositories other than the
// targets, and says how many went. Other images on the engine are the user's and
// stay, also untagged ones. An image goes by its tags in our repository, so a
// tag the user gave it stays too (and Podman refuses an ID with several tags).
// One image that can't be removed does not stop the rest.
func (o *orchestrator) pruneSuperseded(ctx context.Context) (int, error) {
	ids := append(slices.Concat(stack.Services, runtimeIDs), toolsUpdaterID)
	// Every target stays: components may share a repository but not a version.
	var keep []string
	for _, id := range ids {
		r, ok := o.manifest.ComponentImage(id)
		if !ok {
			continue
		}
		have, err := o.engine.ImageID(ctx, r.Reference())
		if err != nil {
			return 0, err
		}
		if have != "" {
			keep = append(keep, have)
		}
	}
	removed := 0
	var failed error
	for _, id := range ids {
		r, ok := o.manifest.ComponentImage(id)
		if !ok {
			continue
		}
		repos := []string{stack.ImageRepo(r.Image)}
		for _, former := range stack.FormerRepos(id) {
			if former != repos[0] {
				repos = append(repos, former)
			}
		}
		// All lists before the first removal.
		found := make([][]stack.ImageSummary, len(repos))
		for i, repo := range repos {
			var err error
			if found[i], err = o.engine.ListImages(ctx, repo); err != nil {
				return removed, err
			}
		}
		for i, repo := range repos {
			for _, image := range found[i] {
				names := ourNames(image, repo)
				if slices.Contains(keep, image.ID) || len(names) == 0 {
					continue
				}
				gone := true
				for _, name := range names {
					err := ignoreMissing(o.engine.RemoveImage(ctx, name))
					gone = gone && err == nil
					if err != nil && !stack.IsConflict(err) && failed == nil {
						failed = err
					}
				}
				if gone {
					removed++
				}
			}
		}
	}
	return removed, failed
}

// ourNames are the names to remove image by; none when it is the user's.
func ourNames(image stack.ImageSummary, repo string) []string {
	var ours []string
	untagged := true
	for _, t := range image.RepoTags {
		if stack.ImageRepo(t) == repo {
			ours = append(ours, t)
		}
		untagged = untagged && t == "<none>:<none>"
	}
	if len(ours) == 0 && untagged {
		// Its digest names our repository.
		return []string{image.ID}
	}
	return ours
}
