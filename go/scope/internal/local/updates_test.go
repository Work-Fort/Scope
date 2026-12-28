// SPDX-License-Identifier: Apache-2.0

package local

import (
	"context"
	"slices"
	"strings"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/local/stack"
	"github.com/Work-Fort/Scope/go/scope/internal/local/stack/stacktest"
)

func (h *harness) helpers() helpers {
	return helpers{
		readTools: func(context.Context, stack.Engine, *stack.Manifest) ([]Tool, bool, error) {
			return h.tools, h.toolsOK, nil
		},
		downloadTools: func(_ context.Context, _ stack.Engine, _ *stack.Manifest, tools []string, _ stack.NetworkRuntime) (int64, bool, error) {
			h.downloads = append(h.downloads, tools)
			return 0, true, nil
		},
		restartAgent: func(_ context.Context, agent string) (bool, string) {
			h.restarts = append(h.restarts, agent)
			return false, h.restartMsg
		},
	}
}

func (h *harness) inspect() *StackUpdates {
	h.t.Helper()
	u, err := h.o.inspect(h.t.Context(), h.helpers(), ChannelReport{})
	check(h.t, err)
	return u
}

func (h *harness) pending() (out []string) {
	h.t.Helper()
	for _, c := range h.inspect().Components {
		if c.Pending {
			out = append(out, c.ID)
		}
	}
	return
}

func (h *harness) tryApply(allow bool) error {
	_, err := h.o.apply(h.t.Context(), h.helpers(), stack.NetworkRuntime{}, allow, ChannelReport{})
	return err
}

func (h *harness) apply(allow bool) *ApplyOutcome {
	h.t.Helper()
	out, err := h.o.apply(h.t.Context(), h.helpers(), stack.NetworkRuntime{}, allow, ChannelReport{})
	check(h.t, err)
	return out
}

// run starts a container as Flow does.
func (h *harness) run(name, image string, labels ...string) {
	h.t.Helper()
	c := stack.NewContainerSpec(name, image)
	c.Labels = stack.Labels(labels...)
	check(h.t, h.engine.CreateContainer(h.t.Context(), &c))
	check(h.t, h.engine.StartContainer(h.t.Context(), name))
}

func TestInspect(t *testing.T) {
	h := newHarness(t)
	u := h.inspect()
	equal(t, u.Initialized, false)
	h.init()
	u = h.inspect()
	if u.Pending || u.Fingerprint != nil || !u.Initialized {
		t.Fatalf("%+v", u)
	}
	pylon := u.component("pylon")
	equal(t, pylon.Kind, "service")
	equal(t, *pylon.Current.Version, "v0.40.0")
	equal(t, *pylon.Target.Version, "v0.40.0")
	equal(t, u.component("adjutant-acp").Kind, "worker_runtime")

	h.setImage("hive", "ghcr.io/work-fort/hive:v0.118.0")
	h.setImage("adjutant-acp", "ghcr.io/work-fort/adjutant:v0.118.0")
	// Flow's settings name the worker image, so Flow changes with it.
	equal(t, h.pending(), []string{"hive", "flow", "adjutant-acp"})
	u = h.inspect()
	equal(t, u.component("hive").Reason, "new_version")
	equal(t, *u.component("hive").Current.Version, "v0.117.0")
	equal(t, *u.component("hive").Target.Version, "v0.118.0")
	equal(t, u.component("flow").Reason, "settings_changed")
	equal(t, u.component("adjutant-acp").Reason, "new_version")
	equal(t, *u.component("adjutant-acp").Current.Version, "v0.117.2")
	if u.Fingerprint == nil || len(*u.Fingerprint) != 16 {
		t.Fatal("no fingerprint")
	}
}

func TestInspectSeesAMovedTag(t *testing.T) {
	h := newHarness(t).init()
	h.state(func(s *stacktest.State) { s.ImageIDs["ghcr.io/work-fort/combine:v0.72.9"] = "sha256:new" })
	equal(t, h.pending(), []string{"combine"})
	c := h.inspect().component("combine")
	equal(t, c.Reason, "new_image")
	equal(t, *c.Target.Digest, "sha256:new")
}

func TestNewestLocalRuntimeIsCurrent(t *testing.T) {
	h := newHarness(t).init()
	h.setImage("adjutant-acp", "ghcr.io/work-fort/adjutant:v0.200.0")
	h.state(func(s *stacktest.State) {
		s.ExtraImages["ghcr.io/work-fort/adjutant:v0.99.0"] = "sha256:old"
		s.ExtraImages["ghcr.io/work-fort/adjutant:zzz"] = "sha256:zzz"
	})
	equal(t, *h.inspect().component("adjutant-acp").Current.Version, "v0.117.2")
	h.state(func(s *stacktest.State) { clear(s.ExtraImages); s.Pulled = nil })
	equal(t, h.inspect().component("adjutant-acp").Reason, "not_downloaded")
}

func TestApplyWaitsForConfirmation(t *testing.T) {
	h := newHarness(t).init()
	h.run("workfort-adjutant-wi_1", "acp", workerLabel, "wi_1")
	h.run("workfort-provider-test", "ghcr.io/work-fort/adjutant-acp:v0.87.0") // neither label, but a runtime's image
	stopped := stack.NewContainerSpec("workfort-adjutant-wi_2", "x")
	stopped.Labels = stack.Labels(workerLabel, "wi_2")
	check(t, h.engine.CreateContainer(t.Context(), &stopped))
	h.setImage("hive", "ghcr.io/work-fort/hive:v0.118.0")

	var out *ApplyOutcome
	noneWith(t, h.callsOf(func() { out = h.apply(false) }), "pull", "stop", "remove")
	equal(t, out.Status, "needs_confirmation")
	equal(t, len(out.Updates.ActiveWorkers), 2)
	equal(t, *out.Updates.ActiveWorkers[0].WorkItem, "wi_1")
	equal(t, h.events[len(h.events)-1], Progress{Step: "workers", Status: "waiting", Message: "2 agents are running; confirm to update anyway, or wait"})

	equal(t, h.apply(true).Status, "updated")
	equal(t, h.spec("workfort-hive").Image, "ghcr.io/work-fort/hive:v0.118.0")
	out = nil
	noneWith(t, h.callsOf(func() { out = h.apply(false) }), "pull", "create ", "remove")
	equal(t, out.Status, "up_to_date")
}

func TestApplyOrderVolumesAndPrune(t *testing.T) {
	h := newHarness(t).init()
	const oldACP = "ghcr.io/work-fort/adjutant-acp:v0.57.0"
	h.state(func(s *stacktest.State) {
		s.ExtraImages[oldACP] = "sha256:acp-old"
		s.ExtraImages["localhost/mine:keep"] = "sha256:acp-old" // the user's own tag on that image
	})
	before := h.names(volumes)
	h.setImage("combine", "ghcr.io/work-fort/combine:v0.23.0")
	h.setImage("pylon", "ghcr.io/work-fort/pylon:v0.20.1")
	h.setImage("adjutant-native", "ghcr.io/work-fort/adjutant:v0.118.0")
	var out *ApplyOutcome
	calls := h.callsOf(func() { out = h.apply(false) })
	equal(t, out.Updated, []string{"adjutant-native", "pylon", "flow", "combine"})
	equal(t, out.Updates.Pending, false)
	inOrderOf(t, calls, "pull ghcr.io/work-fort/pylon:v0.20.1", "pull ghcr.io/work-fort/combine:v0.23.0",
		"pull ghcr.io/work-fort/adjutant:v0.118.0", "remove workfort-pylon", "create workfort-pylon", "create workfort-flow",
		"create workfort-combine", "remove_image "+oldACP)
	noneWith(t, calls, "remove workfort-hive", "remove workfort-sharkfin", "remove_volume")
	equal(t, h.names(volumes), before)
	h.state(func(s *stacktest.State) {
		contains(t, s.RemovedImages, oldACP, "ghcr.io/work-fort/pylon:v0.40.0")
		noneWith(t, s.RemovedImages, "ghcr.io/work-fort/pylon:v0.20.1", "ghcr.io/work-fort/hive", "ghcr.io/work-fort/adjutant:v0.117.2")
		equal(t, s.ExtraImages["localhost/mine:keep"], "sha256:acp-old")
	})
	var steps []string
	for _, e := range h.events {
		steps = append(steps, e.Step)
	}
	contains(t, steps, "check", "workers", "pull", "tools", "recreate", "health", "prune", "done")
}

func TestUpdateFromTheSplitImagesRestartsAgents(t *testing.T) {
	const old, unused = "ghcr.io/work-fort/adjutant-native:v0.87.0", "ghcr.io/work-fort/adjutant-native:v0.84.3"
	h := newHarness(t).init()
	target := h.o.manifest.Adjutant.Native.Reference()
	h.state(func(s *stacktest.State) {
		s.Pulled = slices.DeleteFunc(s.Pulled, func(i string) bool { return i == target })
		s.ExtraImages[old], s.ExtraImages[unused] = "sha256:old", "sha256:older"
	})
	h.run("workfort-agent-old", old, agentLabel, "old")
	u := h.inspect()
	equal(t, *u.component("adjutant-native").Current.Version, "v0.87.0")
	equal(t, imagesToPull(h.o.manifest, u), []string{target})
	out := h.apply(true)
	equal(t, h.restarts, []string{"old"})
	equal(t, out.Warnings, []string{})
	h.state(func(s *stacktest.State) {
		contains(t, s.RemovedImages, unused)
		noneWith(t, s.RemovedImages, target)
	})
	// A warning doesn't stop the update.
	h.restartMsg = "it is on hold"
	h.setImage("hive", "ghcr.io/work-fort/hive:v0.118.0")
	equal(t, h.apply(true).Warnings, []string{"it is on hold"})
}

func TestApplyFinishesAnInterruptedGamesSetup(t *testing.T) {
	h := updatedToGames(t)
	h.state(func(s *stacktest.State) { s.ExitCodes[localInitContainer] = 1 })
	fails(t, h.tryApply(false), "exited with 1")
	equal(t, h.pending(), []string{"pylon", "combine"})
	h.state(func(s *stacktest.State) { clear(s.ExitCodes) })
	equal(t, h.apply(false).Updated, []string{"pylon", "combine"})
	equal(t, h.readyForGames(), true)

	// Current versions without the key are pending too.
	cfg := h.config()
	cfg.AppGateway = false
	check(t, h.o.paths.SaveConfig(&cfg))
	equal(t, h.pending(), []string{"pylon", "combine"})
	h.gamesSetUp(h.callsOf(func() { h.apply(false) }))
}

func TestToolsUpdate(t *testing.T) {
	h := newHarness(t).init()
	h.tools = []Tool{{Name: "claude", Version: ptr("2.1.0"), OK: true}, {Name: "agy"}}
	h.setImage("adjutant-tools-updater", "ghcr.io/work-fort/adjutant-tools-updater:v0.118.0")
	c := h.inspect().component(toolsID)
	equal(t, c.Reason, "new_updater")
	equal(t, *c.Current.Version, "claude 2.1.0")
	equal(t, *c.Target.Version, "v0.118.0")
	out := h.apply(false)
	contains(t, out.Updated, toolsID)
	equal(t, h.downloads, [][]string{{"claude"}})
	h.toolsOK = false
	equal(t, h.inspect().component(toolsID).Reason, "last_update_failed")
}

func TestEffectiveManifest(t *testing.T) {
	h := newHarness(t)
	base := stack.Embedded()
	equal(t, effectiveManifest(base, h.o.paths) == base, true)
	digest := "sha256:" + strings.Repeat("2", 64)
	check(t, h.o.paths.Write(h.o.paths.StackChannel(), &stack.ChannelManifest{
		Schema: stack.ChannelSchema,
		Images: map[string]stack.ImageRef{"sharkfin": {Image: "ghcr.io/work-fort/sharkfin:v0.132.2", Digest: &digest}},
	}))
	m := effectiveManifest(base, h.o.paths)
	equal(t, m.Service("sharkfin").Reference(), "ghcr.io/work-fort/sharkfin@"+digest)
	equal(t, m.Service("hive").Reference(), base.Service("hive").Reference())
}
