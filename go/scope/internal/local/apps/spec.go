// SPDX-License-Identifier: Apache-2.0

package apps

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"unicode"

	"github.com/Work-Fort/Scope/go/scope/internal/local/stack"
)

const (
	// localAudience is the audience of Local WorkFort tokens.
	localAudience     = "workfort-local"
	defaultHealthPath = "/ui/health"
	generateRandom32  = "random32"
	maxNameLen        = 40
)

// Kinds of app volumes.
const (
	volumeData = "data"
	volumeBind = "bind"
)

// AppVolume is a volume of a catalog app.
type AppVolume struct {
	Name      string `json:"name"`
	MountPath string `json:"mount_path"`
	// Kind is `data` (a managed volume) or `bind` (a folder of the user's).
	Kind     string `json:"kind"`
	ReadOnly bool   `json:"read_only"`
	// Required, for bind volumes: whether a host path must be given. Default true.
	Required *bool `json:"required"`
}

// AppEnvVar is a variable of a catalog app.
type AppEnvVar struct {
	Name     string `json:"name"`
	Required bool   `json:"required"`
	Default  string `json:"default"`
	Secret   bool   `json:"secret"`
	// Generate is empty or `random32`: 32 random bytes as 64 lowercase hex characters.
	Generate *string `json:"generate"`
}

// AppContainer is the container of a catalog app.
type AppContainer struct {
	Image     string   `json:"image"`
	Platforms []string `json:"platforms"`
	Port      uint16   `json:"port"`
	// HealthPath defaults to /ui/health.
	HealthPath *string     `json:"health_path"`
	Volumes    []AppVolume `json:"volumes"`
	Env        []AppEnvVar `json:"env"`
}

func (c *AppContainer) healthPath() string {
	if c.HealthPath == nil {
		return defaultHealthPath
	}
	return *c.HealthPath
}

// AppInstallSpec is a catalog app (the part of `catalog.json` v1 that the engine
// needs) as the App Store hands it to local_app_install.
type AppInstallSpec struct {
	Name      string       `json:"name"`
	Label     string       `json:"label"`
	Version   string       `json:"version"`
	Container AppContainer `json:"container"`
}

// AppInstallInputs is what the user entered: values and host folders by name. An
// empty secret keeps the stored one (or generates one for `random32`).
type AppInstallInputs struct {
	Env   map[string]string `json:"env"`
	Binds map[string]string `json:"binds"`
}

// String leaves the values out: they can be secret.
func (i AppInstallInputs) String() string {
	names := make([]string, 0, len(i.Env))
	for n := range i.Env {
		names = append(names, n)
	}
	slices.Sort(names)
	return fmt.Sprintf("{env: %v, binds: %v}", names, i.Binds)
}

// GoString is [AppInstallInputs.String].
func (i AppInstallInputs) GoString() string { return i.String() }

// OidcContext has Local WorkFort's token settings, for `${WORKFORT_OIDC_*}`.
type OidcContext struct {
	Issuer   string `json:"issuer"`
	Audience string `json:"audience"`
	JwksURL  string `json:"jwksUrl"`
}

// oidcContext is that of an initialized Local WorkFort: the issuer is Pylon's
// loopback URL, the JWKS URL Pylon's address on the network.
func oidcContext(issuerURL string, pylonPort uint16) OidcContext {
	return OidcContext{
		Issuer:   strings.TrimRight(issuerURL, "/"),
		Audience: localAudience,
		JwksURL:  fmt.Sprintf("http://pylon:%d/.well-known/jwks.json", pylonPort),
	}
}

// substitute puts the Local WorkFort's values into the placeholders of value.
func (c OidcContext) substitute(value string) string {
	value = strings.ReplaceAll(value, "${WORKFORT_OIDC_ISSUER}", c.Issuer)
	value = strings.ReplaceAll(value, "${WORKFORT_OIDC_AUDIENCE}", c.Audience)
	return strings.ReplaceAll(value, "${WORKFORT_OIDC_JWKS_URL}", c.JwksURL)
}

// allBytes: s starts with a byte that first accepts and has only bytes that rest
// accepts after it.
func allBytes(s string, first, rest func(byte) bool) bool {
	if s == "" || !first(s[0]) {
		return false
	}
	for i := 1; i < len(s); i++ {
		if !rest(s[i]) {
			return false
		}
	}
	return true
}

// validateName accepts ^[a-z0-9][a-z0-9-]*$, at most 40 characters, and no core
// service. The name goes into container, volume and file names.
func validateName(name string) error {
	if !allBytes(name, isLowerAlnum, func(c byte) bool { return isLowerAlnum(c) || c == '-' }) {
		return fmt.Errorf("app name %q must match ^[a-z0-9][a-z0-9-]*$", name)
	}
	if len(name) > maxNameLen {
		return fmt.Errorf("app name %s is longer than %d characters", name, maxNameLen)
	}
	if slices.Contains(coreServices, name) {
		return fmt.Errorf("%s is a Local WorkFort core service; apps cannot use that name", name)
	}
	return nil
}

func isTag(tag string) bool {
	return len(tag) <= 128 && allBytes(tag,
		func(c byte) bool { return isAlnum(c) || c == '_' },
		func(c byte) bool { return isAlnum(c) || c == '_' || c == '.' || c == '-' })
}

func isLowerHex64(s string) bool {
	return len(s) == 64 && strings.Trim(s, "0123456789abcdef") == ""
}

// validateImage wants an image pinned to a version tag, a `@sha256:` digest, or
// both (`repo:tag@sha256:…`, where the engine goes by the digest). `:latest` needs
// a digest.
func validateImage(image string) error {
	bad := fmt.Errorf("image %s must be pinned to a version tag or digest (never :latest)", image)
	if hasSpaceOrControl(image) {
		return bad
	}
	name, digest, hasDigest := strings.Cut(image, "@")
	last := name[strings.LastIndex(name, "/")+1:]
	repo, tag, hasTag := last, "", false
	if i := strings.LastIndex(last, ":"); i >= 0 {
		repo, tag, hasTag = last[:i], last[i+1:], true
	}
	if repo == "" || hasTag && !isTag(tag) {
		return bad
	}
	if hasDigest {
		hex, ok := strings.CutPrefix(digest, "sha256:")
		if !ok || !isLowerHex64(hex) {
			return bad
		}
		return nil
	}
	if !hasTag || tag == "latest" {
		return bad
	}
	return nil
}

// checkPlatform: the engine runs linux/<arch> (the normalized amd64 or arm64).
func checkPlatform(platforms []string, os, arch string) error {
	if os = strings.TrimSpace(os); os == "" {
		os = "linux"
	}
	want := os + "/" + arch
	for _, p := range platforms {
		if p = strings.TrimSpace(p); p == want || strings.HasPrefix(p, want+"/") {
			return nil
		}
	}
	return fmt.Errorf("this app is built for %s; your container engine runs %s", strings.Join(platforms, ", "), want)
}

func validEnvName(n string) bool {
	return allBytes(n,
		func(c byte) bool { return c == '_' || isAlnum(c) && (c < '0' || c > '9') },
		func(c byte) bool { return c == '_' || isAlnum(c) })
}

func validVolumeName(n string) bool {
	return allBytes(n, isLowerAlnum, func(c byte) bool { return isLowerAlnum(c) || c == '_' || c == '-' })
}

func validContainerPath(p string) bool {
	return strings.HasPrefix(p, "/") && p != "/" && !strings.Contains(p, "\x00") &&
		!slices.Contains(strings.Split(p, "/"), "..")
}

// validateSpec checks the whole spec, except the engine's platform.
func validateSpec(spec *AppInstallSpec) error {
	if err := validateName(spec.Name); err != nil {
		return err
	}
	c := &spec.Container
	if err := validateImage(c.Image); err != nil {
		return err
	}
	if c.Port == 0 {
		return errors.New("container.port must be 1-65535")
	}
	if len(c.Platforms) == 0 {
		return errors.New("container.platforms must not be empty")
	}
	if h := c.healthPath(); !strings.HasPrefix(h, "/") || strings.ContainsFunc(h, unicode.IsSpace) {
		return errors.New("container.health_path must be an absolute path")
	}
	names, mounts := map[string]bool{}, map[string]bool{}
	for _, v := range c.Volumes {
		if !validVolumeName(v.Name) {
			return fmt.Errorf("volume name %q is not valid", v.Name)
		}
		if names[v.Name] {
			return fmt.Errorf("volume %s is listed twice", v.Name)
		}
		names[v.Name] = true
		if !validContainerPath(v.MountPath) || mounts[v.MountPath] {
			return fmt.Errorf("volume %s needs a unique absolute mount_path", v.Name)
		}
		mounts[v.MountPath] = true
		if v.Kind != volumeData && v.Kind != volumeBind {
			return fmt.Errorf("volume %s has the unknown kind %q", v.Name, v.Kind)
		}
	}
	vars := map[string]bool{}
	for _, e := range c.Env {
		if !validEnvName(e.Name) {
			return fmt.Errorf("%q is not a valid variable name", e.Name)
		}
		if vars[e.Name] {
			return fmt.Errorf("variable %s is listed twice", e.Name)
		}
		vars[e.Name] = true
		if e.Generate != nil && *e.Generate != generateRandom32 {
			return fmt.Errorf("%s: unknown generator %s", e.Name, *e.Generate)
		}
	}
	return nil
}

// validateBindPath checks a bind source: an absolute, existing directory without
// `..`. The path stays as the user gave it.
func validateBindPath(raw string) (string, error) {
	p := strings.TrimSpace(raw)
	parts := strings.FieldsFunc(p, func(r rune) bool { return r < 0x80 && os.IsPathSeparator(uint8(r)) })
	if !filepath.IsAbs(p) || slices.Contains(parts, "..") {
		return "", fmt.Errorf("%s is not an absolute host path", p)
	}
	if strings.Contains(raw, "\x00") {
		return "", errors.New("host paths cannot contain NUL")
	}
	if info, err := os.Stat(p); err != nil || !info.IsDir() {
		return "", fmt.Errorf("%s is not a directory on this machine", p)
	}
	return p, nil
}

func decodeArgs(args json.RawMessage, into any) error {
	if len(args) == 0 {
		return nil
	}
	if err := json.Unmarshal(args, into); err != nil {
		// Not the decoder's own text: it can quote a value, and values can be secret.
		return errors.New("the arguments of the command are not valid")
	}
	return nil
}

var coreServices = append(slices.Clone(stack.Services), stack.SeedConsumers...)
