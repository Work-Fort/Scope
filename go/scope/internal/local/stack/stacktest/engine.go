// SPDX-License-Identifier: Apache-2.0

// Package stacktest has an in-memory container engine that records every call.
package stacktest

import (
	"context"
	"fmt"
	"maps"
	"slices"
	"strings"
	"sync"

	"github.com/Work-Fort/Scope/go/scope/internal/local/stack"
)

type Container struct {
	Spec     stack.ContainerSpec
	Running  bool
	ExitCode int64
	// ImageID is the image's ID when the container was created.
	ImageID string
}

type FileKey struct{ Container, Path string }

type Upload struct {
	Container, Dir string
	File           stack.UploadFile
}

// State is what the engine holds. Read and change it inside Engine.With.
type State struct {
	Info       stack.EngineInfo
	Calls      []string
	Pulled     []string
	Networks   map[string]map[string]string
	Volumes    map[string]map[string]string
	Containers map[string]*Container
	Created    []stack.ContainerSpec
	// Files are the contents served by ReadFile.
	Files map[FileKey][]byte
	// ExitCodes by container name; default 0.
	ExitCodes map[string]int64
	Logs      map[string][]string
	// StickyVolumes silently stay when removed (to test verification).
	StickyVolumes map[string]bool
	// PullFailures makes PullImage fail for these images.
	PullFailures map[string]bool
	Uploads      []Upload
	// ImageIDs are local image IDs by reference; a pulled image without one gets
	// `sha256:<reference>`.
	ImageIDs map[string]string
	// ExtraImages are other local images (e.g. superseded versions) by reference.
	ExtraImages   map[string]string
	RemovedImages []string
	// StartFailures and UploadFailures are messages by container name.
	StartFailures  map[string]string
	UploadFailures map[string]string
}

type Engine struct {
	mu    sync.Mutex
	state State
	// WaitGate, when set before use, holds each WaitContainer until it receives
	// (or the channel is closed).
	WaitGate chan struct{}
}

var _ stack.Engine = (*Engine)(nil)

func New() *Engine {
	return &Engine{state: State{
		Info: stack.EngineInfo{
			Flavor: "docker", Version: "27.0.0", APIVersion: "1.46", OS: "linux", Arch: "amd64",
			MemTotal: 16 << 30, CPUs: 8,
		},
		Networks:       map[string]map[string]string{},
		Volumes:        map[string]map[string]string{},
		Containers:     map[string]*Container{},
		Files:          map[FileKey][]byte{},
		ExitCodes:      map[string]int64{},
		Logs:           map[string][]string{},
		StickyVolumes:  map[string]bool{},
		PullFailures:   map[string]bool{},
		ImageIDs:       map[string]string{},
		ExtraImages:    map[string]string{},
		StartFailures:  map[string]string{},
		UploadFailures: map[string]string{},
	}}
}

// With runs f with the state locked; f must not call the engine.
func (e *Engine) With(f func(s *State)) {
	e.mu.Lock()
	defer e.mu.Unlock()
	f(&e.state)
}

// Calls is a copy of the log: `pull <image>`, `create <container>`, `start …`,
// `stop …`, `remove …`, `wait …`, `create_volume …` and so on.
func (e *Engine) Calls() []string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return slices.Clone(e.state.Calls)
}

// Created is the latest spec that a container called name was created from; it
// panics when there was none.
func (e *Engine) Created(name string) stack.ContainerSpec {
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, c := range slices.Backward(e.state.Created) {
		if c.Name == name {
			return c.Clone()
		}
	}
	panic("container " + name + " was never created")
}

// LocalImageID is "" for an image that isn't there.
func (s *State) LocalImageID(image string) string {
	if id, ok := s.ExtraImages[image]; ok {
		return id
	}
	if !slices.Contains(s.Pulled, image) {
		return ""
	}
	if id, ok := s.ImageIDs[image]; ok {
		return id
	}
	return "sha256:" + image
}

// lock logs a call (when not "") and returns the state and its unlock.
func (e *Engine) lock(call string) (*State, func()) {
	e.mu.Lock()
	if call != "" {
		e.state.Calls = append(e.state.Calls, call)
	}
	return &e.state, e.mu.Unlock
}

func (e *Engine) Info(context.Context) (stack.EngineInfo, error) {
	s, unlock := e.lock("info")
	defer unlock()
	return s.Info, nil
}

func (e *Engine) PullImage(_ context.Context, image string) error {
	s, unlock := e.lock("pull " + image)
	defer unlock()
	if s.PullFailures[image] {
		return stack.Failed("pull " + image + " failed")
	}
	s.Pulled = append(s.Pulled, image)
	return nil
}

func (e *Engine) ImageExists(_ context.Context, image string) (bool, error) {
	s, unlock := e.lock("")
	defer unlock()
	return slices.Contains(s.Pulled, image), nil
}

func (e *Engine) ImageID(_ context.Context, image string) (string, error) {
	s, unlock := e.lock("")
	defer unlock()
	return s.LocalImageID(image), nil
}

func (e *Engine) ListImages(_ context.Context, reference string) ([]stack.ImageSummary, error) {
	s, unlock := e.lock("")
	defer unlock()
	refs := slices.AppendSeq(slices.Clone(s.Pulled), maps.Keys(s.ExtraImages))
	slices.Sort(refs)
	out := []stack.ImageSummary{}
	for _, r := range slices.Compact(refs) {
		if stack.ImageRepo(r) != stack.ImageRepo(reference) {
			continue
		}
		i := stack.ImageSummary{ID: s.LocalImageID(r), RepoTags: []string{}, RepoDigests: []string{}}
		if strings.Contains(r, "@") {
			i.RepoDigests = append(i.RepoDigests, r)
		} else {
			i.RepoTags = append(i.RepoTags, r)
		}
		out = append(out, i)
	}
	return out, nil
}

func (e *Engine) RemoveImage(_ context.Context, image string) error {
	s, unlock := e.lock("remove_image " + image)
	defer unlock()
	for _, c := range s.Containers {
		if c.Spec.Image == image || s.LocalImageID(c.Spec.Image) == image {
			return stack.Conflict(image + " is in use")
		}
	}
	s.RemovedImages = append(s.RemovedImages, image)
	s.Pulled = slices.DeleteFunc(s.Pulled, func(p string) bool { return p == image || s.ImageIDs[p] == image })
	maps.DeleteFunc(s.ExtraImages, func(r, id string) bool {
		return r == image || id == image || s.ImageIDs[r] == image
	})
	return nil
}

func (e *Engine) CreateNetwork(_ context.Context, name string, labels map[string]string) error {
	s, unlock := e.lock("create_network " + name)
	defer unlock()
	s.Networks[name] = maps.Clone(labels)
	return nil
}

func (e *Engine) NetworkExists(_ context.Context, name string) (bool, error) {
	s, unlock := e.lock("")
	defer unlock()
	_, ok := s.Networks[name]
	return ok, nil
}

func (e *Engine) RemoveNetwork(_ context.Context, name string) error {
	s, unlock := e.lock("remove_network " + name)
	defer unlock()
	if _, ok := s.Networks[name]; !ok {
		return stack.NotFound(name)
	}
	delete(s.Networks, name)
	return nil
}

func (e *Engine) CreateVolume(_ context.Context, name string, labels map[string]string) error {
	s, unlock := e.lock("create_volume " + name)
	defer unlock()
	s.Volumes[name] = maps.Clone(labels)
	return nil
}

func (e *Engine) VolumeExists(_ context.Context, name string) (bool, error) {
	s, unlock := e.lock("")
	defer unlock()
	_, ok := s.Volumes[name]
	return ok, nil
}

func (e *Engine) RemoveVolume(_ context.Context, name string) error {
	s, unlock := e.lock("remove_volume " + name)
	defer unlock()
	if s.StickyVolumes[name] {
		return nil
	}
	// Also by a stopped container, as in real engines.
	for _, c := range s.Containers {
		for _, m := range c.Spec.Mounts {
			if m.Kind == stack.MountVolume && m.Source == name {
				return stack.Conflict("volume " + name + " is in use")
			}
		}
	}
	if _, ok := s.Volumes[name]; !ok {
		return stack.NotFound(name)
	}
	delete(s.Volumes, name)
	return nil
}

func (e *Engine) ListVolumes(_ context.Context, label, value string) ([]string, error) {
	s, unlock := e.lock("")
	defer unlock()
	out := []string{}
	for _, n := range slices.Sorted(maps.Keys(s.Volumes)) {
		if matches(s.Volumes[n], label, value) {
			out = append(out, n)
		}
	}
	return out, nil
}

func (e *Engine) CreateContainer(_ context.Context, spec *stack.ContainerSpec) error {
	s, unlock := e.lock("create " + spec.Name)
	defer unlock()
	if _, ok := s.Containers[spec.Name]; ok {
		return stack.Conflict(spec.Name)
	}
	for _, m := range spec.Mounts {
		if _, ok := s.Volumes[m.Source]; m.Kind == stack.MountVolume && !ok {
			// Engines create missing named volumes on demand.
			s.Volumes[m.Source] = map[string]string{}
		}
	}
	s.Created = append(s.Created, spec.Clone())
	s.Containers[spec.Name] = &Container{Spec: spec.Clone(), ImageID: s.LocalImageID(spec.Image)}
	return nil
}

func (e *Engine) StartContainer(_ context.Context, name string) error {
	s, unlock := e.lock("start " + name)
	defer unlock()
	c, ok := s.Containers[name]
	if !ok {
		return stack.NotFound(name)
	}
	if msg, fails := s.StartFailures[name]; fails {
		return stack.Failed(msg)
	}
	c.Running = true
	return nil
}

func (e *Engine) StopContainer(_ context.Context, name string) error {
	s, unlock := e.lock("stop " + name)
	defer unlock()
	c, ok := s.Containers[name]
	if !ok {
		return stack.NotFound(name)
	}
	c.Running = false
	return nil
}

func (e *Engine) RemoveContainer(_ context.Context, name string) error {
	s, unlock := e.lock("remove " + name)
	defer unlock()
	if _, ok := s.Containers[name]; !ok {
		return stack.NotFound(name)
	}
	delete(s.Containers, name)
	return nil
}

func (e *Engine) WaitContainer(ctx context.Context, name string) (int64, error) {
	_, unlock := e.lock("wait " + name)
	unlock()
	if e.WaitGate != nil {
		select {
		case <-e.WaitGate:
		case <-ctx.Done():
			return 0, stack.Failed(fmt.Sprintf("wait %s: %v", name, ctx.Err()))
		}
	}
	s, unlock := e.lock("")
	defer unlock()
	c, ok := s.Containers[name]
	if !ok {
		return 0, stack.NotFound(name)
	}
	c.Running, c.ExitCode = false, s.ExitCodes[name]
	return c.ExitCode, nil
}

func (e *Engine) ListContainers(_ context.Context, label, value string) ([]stack.ContainerSummary, error) {
	s, unlock := e.lock("")
	defer unlock()
	out := []stack.ContainerSummary{}
	for _, n := range slices.Sorted(maps.Keys(s.Containers)) {
		c := s.Containers[n]
		if !matches(c.Spec.Labels, label, value) {
			continue
		}
		state := "exited"
		if c.Running {
			state = "running"
		}
		out = append(out, stack.ContainerSummary{
			Name: n, Image: c.Spec.Image, State: state, Labels: maps.Clone(c.Spec.Labels), ImageID: c.ImageID,
		})
	}
	return out, nil
}

func (e *Engine) Logs(_ context.Context, name string, tail int) (string, error) {
	s, unlock := e.lock("")
	defer unlock()
	lines := s.Logs[name]
	return strings.Join(lines[max(0, len(lines)-tail):], "\n"), nil
}

func (e *Engine) ReadFile(_ context.Context, container, path string) ([]byte, error) {
	s, unlock := e.lock("read_file " + container + " " + path)
	defer unlock()
	b, ok := s.Files[FileKey{container, path}]
	if !ok {
		return nil, stack.NotFound(container + ":" + path)
	}
	return slices.Clone(b), nil
}

func (e *Engine) UploadFiles(_ context.Context, container, dir string, files []stack.UploadFile) error {
	s, unlock := e.lock("upload " + container + " " + dir)
	defer unlock()
	if _, ok := s.Containers[container]; !ok {
		return stack.NotFound(container)
	}
	if msg, fails := s.UploadFailures[container]; fails {
		return stack.Failed(msg)
	}
	for _, f := range files {
		f.Data = slices.Clone(f.Data)
		s.Uploads = append(s.Uploads, Upload{container, dir, f})
	}
	return nil
}

func matches(labels map[string]string, label, value string) bool {
	v, ok := labels[label]
	return ok && v == value
}
