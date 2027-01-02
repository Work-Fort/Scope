// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"unicode/utf8"
)

// DefaultConfig is the root-owned config file. It stays a file, and is never changed
// through the socket: it is the security boundary, so nothing that talks to the service may
// loosen it.
const DefaultConfig = "/etc/workfort/sudo-approver.toml"

// rootGroups are groups whose members can become root without asking anyone. input and
// uinput are here because they allow clicking Approve by injecting input.
var rootGroups = []string{"root", "wheel", "sudo", "admin", "docker", "libvirt", "disk", "lxd", "incus",
	"incus-admin", "kmem", "mem", "shadow", "staff", "input", "uinput"}

// Config is what the file says. linux/sudo-approver.example.toml explains the settings.
type Config struct {
	// LoadedFrom is the file, as an absolute path. Not a setting.
	LoadedFrom           string
	AdminGroup           string
	AgentAccounts        []string
	SocketPath           string
	ExpiresAfterSeconds  uint64 // 0: requests don't expire.
	MaxOpenRequests      int
	MaxRequestsPerWindow int
	RequestWindowSeconds uint64
	// InlineApproveMaxLength is the longest command, in characters, that may be approved on
	// the notification itself. 0: every request needs the Review window.
	InlineApproveMaxLength int
	ForbiddenGroups        []string
	StateDir               string
	JobsDir                string
	PlansDir               string
	JobStopSeconds         uint64
	WrapperPath            string
	SudoPath               string
	LocalApproval          bool
	Remote                 *RemoteConfig // nil: no signed answers through Flow.
}

// RemoteConfig is the way to Flow. The machine only connects out, as itself.
type RemoteConfig struct {
	MachineID      string
	FlowURL        string
	FlowInstance   string
	StepIDPrefix   string // "": the default.
	TokenFile      string
	ClientCertFile string
	ClientKeyFile  string
	CAFile         string
}

// StepID is the ID of one of the workflow's steps.
func (r *RemoteConfig) StepID(step string) string {
	if r.StepIDPrefix != "" {
		return r.StepIDPrefix + step
	}
	return "stp_sudo_" + r.MachineID + "_" + step
}

func only(s, more string) bool {
	return !strings.ContainsFunc(s, func(c rune) bool {
		return !(c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || strings.ContainsRune(more, c))
	})
}

func parseRemote(t *table) (*RemoteConfig, error) {
	word := func(s, more string) bool { return s != "" && len(s) <= 100 && only(s, more) }
	_, prefixed := t.in["step_id_prefix"]
	r := &RemoteConfig{
		MachineID: t.need("machine_id"), FlowURL: t.need("flow_url"), FlowInstance: t.need("flow_instance"),
		StepIDPrefix: optional(t, "step_id_prefix", ""),
	}
	given := 0
	for name, to := range map[string]*string{"token_file": &r.TokenFile, "client_cert_file": &r.ClientCertFile,
		"client_key_file": &r.ClientKeyFile, "ca_file": &r.CAFile} {
		if _, there := t.in[name]; !there {
			continue
		}
		given++
		if *to = optional(t, name, ""); !strings.HasPrefix(*to, "/") {
			t.fail("the files in remote must be absolute paths")
		}
	}
	if err := t.end(); err != nil {
		return nil, err
	}
	// Anything else would send the credentials in the clear.
	rest, safe := strings.CutPrefix(r.FlowURL, "https://")
	for _, local := range []string{"http://127.0.0.1:", "http://[::1]:"} {
		if !safe {
			rest, safe = strings.CutPrefix(r.FlowURL, local)
		}
	}
	switch {
	case !word(r.MachineID, "-_."):
		return nil, errors.New("remote.machine_id must be letters, digits, '-', '_' and '.'")
	case !word(r.FlowInstance, "-_"):
		return nil, errors.New("remote.flow_instance must be the ID of a Flow instance")
	case prefixed && !word(r.StepIDPrefix, "-_."):
		return nil, errors.New("remote.step_id_prefix must be letters, digits, '-', '_' and '.'")
	case !safe || rest == "" || strings.ContainsAny(rest, "?#@ "):
		return nil, errors.New("remote.flow_url must start with https://")
	case (r.ClientCertFile == "") != (r.ClientKeyFile == ""):
		return nil, errors.New("remote.client_cert_file and remote.client_key_file belong together")
	case r.TokenFile == "" && r.ClientCertFile == "":
		return nil, errors.New("remote needs token_file or client_cert_file")
	}
	return r, nil
}

// LoadConfig reads the file, which only trusted (root) may be able to change.
func LoadConfig(path string, trusted uint32) (*Config, error) {
	real, err := canonical(path)
	if err != nil {
		return nil, at(path, err)
	}
	if err := onlyChangeableBy(real, trusted); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	text, err := os.ReadFile(real)
	if err != nil {
		return nil, at(path, err)
	}
	c, err := ParseConfig(string(text))
	if err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	if c.LoadedFrom, err = filepath.Abs(path); err != nil {
		return nil, at(path, err)
	}
	return c, nil
}

// ParseConfig reads the text of a config file.
func ParseConfig(text string) (*Config, error) {
	if !utf8.ValidString(text) {
		return nil, errors.New("not valid UTF-8")
	}
	t, err := parseTOML(text)
	if err != nil {
		return nil, err
	}
	_, expires := t.in["expires_after_seconds"]
	c := &Config{
		AdminGroup:             t.need("admin_group"),
		AgentAccounts:          t.texts("agent_accounts", true),
		SocketPath:             optional(t, "socket_path", DefaultSocket),
		ExpiresAfterSeconds:    t.number("expires_after_seconds", 0),
		MaxOpenRequests:        int(t.number("max_open_requests", 5)),
		MaxRequestsPerWindow:   int(t.number("max_requests_per_window", 10)),
		RequestWindowSeconds:   t.number("request_window_seconds", 600),
		InlineApproveMaxLength: int(t.number("inline_approve_max_length", 80)),
		ForbiddenGroups:        t.texts("forbidden_groups", false),
		StateDir:               optional(t, "state_dir", "/var/lib/workfort-sudo-approver"),
		JobsDir:                optional(t, "jobs_dir", "/etc/workfort/sudo-jobs"),
		PlansDir:               optional(t, "plans_dir", "/run/workfort-sudo-approver/plans"),
		JobStopSeconds:         t.number("job_stop_seconds", 10),
		WrapperPath:            optional(t, "wrapper_path", "/usr/bin/workfort-sudo-approve"),
		SudoPath:               optional(t, "sudo_path", "/usr/bin/sudo"),
		LocalApproval:          optional(t, "local_approval", true),
	}
	if remote, ok := take[map[string]any](t, "remote", false); ok {
		if c.Remote, err = parseRemote(&table{in: remote}); err != nil {
			t.fail("%w", err)
		}
	}
	if err := t.end(); err != nil {
		return nil, err
	}
	blank := func(s string) bool { return s == "" || strings.TrimSpace(s) != s }
	switch {
	case blank(c.AdminGroup):
		return nil, errors.New("admin_group must name the machine's admin group")
	case len(c.AgentAccounts) == 0 || slices.ContainsFunc(c.AgentAccounts, blank):
		return nil, errors.New("agent_accounts must list at least one account")
	case slices.ContainsFunc(c.ForbiddenGroups, blank):
		return nil, errors.New("forbidden_groups has an empty name")
	case c.MaxOpenRequests < 1 || c.MaxOpenRequests > 100:
		return nil, errors.New("max_open_requests must be between 1 and 100")
	case c.MaxRequestsPerWindow < 1 || c.MaxRequestsPerWindow > 1000:
		return nil, errors.New("max_requests_per_window must be between 1 and 1000")
	case c.RequestWindowSeconds < 1 || c.RequestWindowSeconds > 86_400:
		return nil, errors.New("request_window_seconds must be between 1 and 86400")
	case c.InlineApproveMaxLength < 0 || c.InlineApproveMaxLength > 200:
		return nil, errors.New("inline_approve_max_length must be 200 or less")
	case c.JobStopSeconds > 300:
		return nil, errors.New("job_stop_seconds must be 300 or less")
	// Also keeps the expiry time in range.
	case expires && (c.ExpiresAfterSeconds == 0 || c.ExpiresAfterSeconds > 366*86_400):
		return nil, errors.New("expires_after_seconds must be between 1 and 31622400")
	case c.Remote == nil && !c.LocalApproval:
		return nil, errors.New("without local_approval, nobody could answer: set up remote")
	}
	for _, p := range [][2]string{{"socket_path", c.SocketPath}, {"state_dir", c.StateDir}, {"jobs_dir", c.JobsDir},
		{"plans_dir", c.PlansDir}, {"wrapper_path", c.WrapperPath}, {"sudo_path", c.SudoPath}} {
		if !strings.HasPrefix(p[1], "/") {
			return nil, fmt.Errorf("%s must be an absolute path", p[0])
		}
	}
	return c, nil
}

// rootGroup is the first of groups that amounts to root, and where it is. -1: none.
func (c *Config) rootGroup(groups []string) int {
	return slices.IndexFunc(groups, func(g string) bool {
		return g == c.AdminGroup || slices.Contains(rootGroups, g) || slices.Contains(c.ForbiddenGroups, g)
	})
}

// DefaultSocket is where the service listens, unless the config says otherwise.
const DefaultSocket = "/run/workfort-sudo-approver/approver.sock"

// Rights are what an account may do on this machine.
type Rights struct {
	// Approves: it can answer sudo requests, here or by signing for the machine.
	Approves bool
	// Root: it is root, or can become root without asking anyone.
	Root bool
}

// RightsOf looks at the machine now. An error means that they are not known, also when the
// config can't be read.
func RightsOf(uid uint32) (Rights, error) {
	return rightsOf(uid, DefaultConfig, DefaultSocket, 0, SystemAccounts{})
}

func rightsOf(uid uint32, config, socket string, trusted uint32, accounts Accounts) (Rights, error) {
	if uid == 0 {
		return Rights{Approves: true, Root: true}, nil
	}
	a, err := accounts.ByUID(uid)
	if err != nil {
		return Rights{}, err
	}
	if a == nil {
		return Rights{}, fmt.Errorf("there is no user %d", uid)
	}
	groups, err := accounts.Groups(*a)
	if err != nil {
		return Rights{}, err
	}
	c := &Config{}
	if _, err := os.Lstat(config); errors.Is(err, os.ErrNotExist) {
		// No service on this machine, unless one runs with a config that we don't know.
		if _, err := os.Lstat(socket); !errors.Is(err, os.ErrNotExist) {
			return Rights{}, errors.New("a sudo approver is here, but not its config")
		}
	} else if c, err = LoadConfig(config, trusted); err != nil {
		return Rights{}, err
	}
	return Rights{Approves: c.AdminGroup != "" && slices.Contains(groups, c.AdminGroup), Root: c.rootGroup(groups) >= 0}, nil
}
