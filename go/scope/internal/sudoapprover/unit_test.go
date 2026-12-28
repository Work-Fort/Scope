// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func wantError(t *testing.T, err error, text string) {
	t.Helper()
	if err == nil || !strings.Contains(err.Error(), text) {
		t.Errorf("got the error %v, want %q", err, text)
	}
}

// Config.

const someConfig = "admin_group = \"wheel\"\nagent_accounts = [\"a\"]\n"

func TestRequiredSettingsAndUnknownOnesFail(t *testing.T) {
	t.Parallel()
	for _, bad := range []string{"", "admin_group = \"wheel\"", "agent_accounts = [\"a\"]", "admin_group = \"\"\nagent_accounts = [\"a\"]",
		"admin_group = \"wheel\"\nagent_accounts = []", someConfig + "admin_grop = 1", someConfig + "max_open_requests = 0",
		someConfig + "max_requests_per_window = 0", someConfig + "request_window_seconds = 0", someConfig + "expires_after_seconds = 0",
		someConfig + "socket_path = \"x.sock\"", someConfig + "max_open_requests = -1", someConfig + "local_approval = 1",
		someConfig + "local_approval = false"} {
		if _, err := ParseConfig(bad); err == nil {
			t.Errorf("%s is accepted", bad)
		}
	}
	c, err := ParseConfig(someConfig)
	check(t, err)
	if c.ExpiresAfterSeconds != 0 || !c.LocalApproval {
		t.Errorf("%+v", c)
	}
	example, err := os.ReadFile("../../../../crates/sudo-approver/linux/sudo-approver.example.toml")
	check(t, err)
	if _, err := ParseConfig(string(example)); err == nil {
		t.Error("the example has usable defaults")
	}
}

func TestRemoteApprovalNeedsAMachineAndASafeWayToFlow(t *testing.T) {
	t.Parallel()
	good := []string{`machine_id = "web-1"`, `flow_url = "https://flow.example"`, `flow_instance = "ins_1"`, `token_file = "/etc/t"`}
	parse := func(lines []string) (*Config, error) {
		return ParseConfig(someConfig + "local_approval = false\n[remote]\n" + strings.Join(lines, "\n"))
	}
	c, err := parse(good)
	check(t, err)
	if got := c.Remote.StepID("waiting"); got != "stp_sudo_web-1_waiting" {
		t.Error(got)
	}
	for _, c := range []struct {
		at  int
		bad string
	}{
		{0, `machine_id = ""`}, {0, `machine_id = "a b"`}, {1, `flow_url = "http://flow.example"`},
		{1, `flow_url = "http://127.0.0.1.example"`}, {1, `flow_url = "https://user@flow.example"`}, {1, `flow_url = "https://"`},
		{2, `flow_instance = "a/../b"`}, {3, ""}, {3, `token_file = "t"`}, {3, `client_cert_file = "/c"`},
		{3, "token_file = \"/t\"\nuser = \"x\""},
	} {
		lines := slices.Clone(good)
		lines[c.at] = c.bad
		if _, err := parse(lines); err == nil {
			t.Errorf("%s is accepted", c.bad)
		}
	}
}

func TestAConfigOthersCanChangeIsRefused(t *testing.T) {
	t.Parallel()
	path := putFile(t, tempDir(t)+"/c.toml", someConfig, 0o644)
	c, err := LoadConfig(path, me())
	check(t, err)
	if c.LoadedFrom != path {
		t.Error(c.LoadedFrom)
	}
	_, err = LoadConfig(path, me()+1)
	wantError(t, err, "")
	check(t, os.Chmod(path, 0o666))
	_, err = LoadConfig(path, me())
	wantError(t, err, "")
}

// Job files.

const deployJob = `
name = "deploy"
description = "Deploys a service"
executable = "/usr/bin/true"
args = ["--to", { input = "service" }, { input = "digest" }]
accounts = ["bot"]
timeout_seconds = 60

[inputs.service]
choices = ["web", "chat"]

[inputs.digest]
pattern = "sha256:[0-9a-f]{64}|latest"
`

func mustParse(t *testing.T, text string) *Definition {
	t.Helper()
	d, err := parseDefinition(text)
	check(t, err)
	return d
}

func fillDeploy(d *Definition, service, digest string) ([]string, error) {
	inputs := map[string]string{"service": service, "digest": digest}
	return fill(d.Args, inputs, ""), d.checkInputs(inputs)
}

func TestEachInputFillsOneArgument(t *testing.T) {
	t.Parallel()
	d, digest := mustParse(t, deployJob), "sha256:"+strings.Repeat("a1", 32)
	got, err := fillDeploy(d, "web", digest)
	if err != nil || !slices.Equal(got, []string{"--to", "web", digest}) {
		t.Error(got, err)
	}
	_, err = fillDeploy(d, "chat", "latest")
	check(t, err)
	for _, bad := range []string{"", "Web", "web ", "web chat", "web;id", "$(id)", "`id`", "web\n", "-web", "we"} {
		if _, err := fillDeploy(d, bad, digest); err == nil {
			t.Errorf("%q is accepted", bad)
		}
	}
	for _, bad := range []string{digest[1:], digest[:70], digest + "a", "x" + digest, digest + "\n", digest + ";id", "x\n" + digest + "\nx",
		"latest2", "-latest"} {
		if _, err := fillDeploy(d, "web", bad); err == nil {
			t.Errorf("%q is accepted", bad)
		}
	}
	wantError(t, d.checkInputs(nil), "missing")
	wantError(t, d.checkInputs(map[string]string{"service": "web", "digest": "latest", "x": "latest"}), "no others")
}

func TestALoosePatternStillRefusesOptionsAndOddCharacters(t *testing.T) {
	t.Parallel()
	d := mustParse(t, strings.Replace(deployJob, "sha256:[0-9a-f]{64}|latest", "(?s).*", 1))
	for _, bad := range []string{"", "-x", "--x", "a\nb", "a\x00", "a\u202eb", "٣", strings.Repeat("x", maxInput+1)} {
		if _, err := fillDeploy(d, "web", bad); err == nil {
			t.Errorf("%.20q is accepted", bad)
		}
	}
	_, err := fillDeploy(d, "web", strings.Repeat("x", maxInput))
	check(t, err)
	// Line by line is still the whole value.
	d = mustParse(t, strings.Replace(deployJob, "sha256:[0-9a-f]{64}|latest", "(?m)^a$", 1))
	_, err = fillDeploy(d, "web", "a")
	check(t, err)
	if _, err = fillDeploy(d, "web", "a\nb"); err == nil {
		t.Error("two lines are accepted")
	}
	// The value alone, without the check for odd characters.
	re, err := whole("(?m)^a$")
	check(t, err)
	if re.MatchString("a\nb") {
		t.Error("the pattern matches a part")
	}
}

func TestPatternsThatRustReadsDifferentlyAreRefused(t *testing.T) {
	t.Parallel()
	for _, bad := range []string{`\Qa\E`, `\C`, `[a-z&&[aeiou]]`, `[a-z--b]`, `[a~~b]`, `[a[b]`, `[[a]`, `[^]a[b]`, `(a)\1`, `[[:alpha:]&&a]`, `a)|(b`} {
		if _, err := whole(bad); err == nil {
			t.Errorf("%s is accepted", bad)
		}
	}
	for good, value := range map[string]string{`[a\[b]+`: "a[b", `[[:alpha:]_]+`: "ab_", `\[a&&b--\]`: "[a&&b--]", `[]a]+`: "]a", `[^]a]`: "b",
		`[a\]b&]+`: "a]b&", `[a-c.-]+`: "a.-"} {
		re, err := whole(good)
		if err != nil || !re.MatchString(value) {
			t.Errorf("%s doesn't match %s: %v", good, value, err)
		}
	}
}

// wantBadJobs replaces a text of the job at a time, and wants the result refused.
func wantBadJobs(t *testing.T, job string, changes [][2]string) {
	t.Helper()
	for _, c := range changes {
		text := strings.Replace(job, c[0], c[1], 1)
		if text == job {
			t.Errorf("no %s", c[0])
		}
		if _, err := parseDefinition(text); err == nil {
			t.Errorf("%s -> %s is accepted", c[0], c[1])
		}
	}
}

func TestMalformedJobFilesAreRefused(t *testing.T) {
	t.Parallel()
	wantBadJobs(t, deployJob, [][2]string{
		{`"deploy"`, `"../deploy"`}, {`"deploy"`, `"Deploy"`}, {`"deploy"`, `""`}, {"Deploys a service", ""}, {"Deploys a service", `a\nb`},
		{"/usr/bin/true", "true"}, {`["bot"]`, `[]`}, {`["bot"]`, `[""]`}, {`["bot"]`, `["no one"]`}, {`["bot"]`, `["b\u202Eot"]`},
		{"= 60", "= 0"}, {"= 60", "= 86401"}, {"= 60", "= -1"}, {"= 60", "= 1.5"}, {"timeout_seconds = 60", ""},
		{"timeout_seconds", "cwd = \"x\"\ntimeout_seconds"}, {"timeout_seconds", "files = [\"x\"]\ntimeout_seconds"},
		{"timeout_seconds", "folders = [\"x\"]\ntimeout_seconds"}, {"timeout_seconds", "ask_every_tim = true\ntimeout_seconds"},
		{`{ input = "digest" }`, `{ input = "other" }`}, {`{ input = "digest" }`, `"x"`}, {`{ input = "digest" }`, `{ input = "digest", x = 1 }`},
		{`"--to"`, `"a\u0000"`}, {`["web", "chat"]`, `[]`}, {`["web", "chat"]`, `["--web"]`}, {`["web", "chat"]`, "[\"web\"]\npattern = \"a\""},
		{`choices = ["web", "chat"]`, ""}, {"|latest", "("},
		{"|latest", ")|(?:latest"}, // Would get out of the group that anchors it.
	})
}

const preparedJob = `
name = "deploy"
description = "Deploys a stack"
executable = "/usr/bin/true"
args = ["up", "--plan", { saved_plan = true }]
accounts = ["bot"]
timeout_seconds = 60
ask_every_time = true

[preparation]
account = "preview"
executable = "/usr/bin/true"
args = ["preview", { input = "stack" }, "--save-plan", { saved_plan = true }]
timeout_seconds = 30

[inputs.stack]
choices = ["dns", "ca"]
`

func TestAPreparationAndTheRunEachGetThePlan(t *testing.T) {
	t.Parallel()
	d, inputs := mustParse(t, preparedJob), map[string]string{"stack": "ca"}
	check(t, d.checkInputs(inputs))
	if got := fill(d.Preparation.Args, inputs, "/a"); !slices.Equal(got, []string{"preview", "ca", "--save-plan", "/a"}) {
		t.Error(got)
	}
	if got := fill(d.Args, inputs, "/b"); !slices.Equal(got, []string{"up", "--plan", "/b"}) {
		t.Error(got)
	}
	if !d.savesPlan() || !slices.Equal(d.unseenInputs(), []string{"stack"}) {
		t.Errorf("%+v", d)
	}
	// It is optional.
	d = mustParse(t, strings.Replace(deployJob, "timeout_seconds", "ask_every_time = true\ntimeout_seconds", 1))
	if !d.AskEveryTime || d.savesPlan() || len(d.unseenInputs()) != 0 {
		t.Errorf("%+v", d)
	}
	_, _, err := checkDefinition(preparedJob, me())
	if err != nil && strings.Contains(err.Error(), "/usr/local") {
		t.Skip("others can change the folders in PATH here: ", err)
	}
	check(t, err)
}

func TestAMalformedPreparationIsRefused(t *testing.T) {
	t.Parallel()
	wantBadJobs(t, preparedJob, [][2]string{
		{"ask_every_time = true", ""}, {"ask_every_time = true", "ask_every_time = false"},
		{"\"preview\"\nexec", "\"root\"\nexec"}, {"\"preview\"\nexec", "\"bot\"\nexec"}, {"\"preview\"\nexec", "\"-x\"\nexec"},
		{"\"preview\"\nexec", "\"#0\"\nexec"}, {"\"preview\"\nexec", "\"\"\nexec"}, {`account = "preview"`, ""},
		{"= 30", "= 0"}, {"timeout_seconds = 30", ""}, {"timeout_seconds = 30", "timeout_seconds = 30\ncwd = \"x\""},
		{"timeout_seconds = 30", "timeout_seconds = 30\nx = 1"},
		// Reviewed and not used, or used and not made.
		{`"--plan", { saved_plan = true }`, `"x"`}, {`"--save-plan", { saved_plan = true }`, `"x"`},
		{"{ saved_plan = true }", "{ saved_plan = false }"}, {`"up"`, "{ saved_plan = true }"},
		{`{ input = "stack" }`, `{ input = "other" }`}, {`{ input = "stack" }`, `"dns"`},
	})
}

func TestAJobSurvivesJSON(t *testing.T) {
	t.Parallel()
	for _, text := range []string{deployJob, preparedJob} {
		d := mustParse(t, text)
		b, err := encode(d)
		check(t, err)
		again := &Definition{}
		check(t, json.Unmarshal(b, again))
		c, err := encode(again)
		if err != nil || string(b) != string(c) {
			t.Errorf("%s\n%s\n%v", b, c, err)
		}
	}
}

// jobOnDisk is a job whose program is a script with a config, in folders of ours.
func jobOnDisk(t *testing.T) (string, *Definition) {
	t.Helper()
	root := tempDir(t)
	d := mustParse(t, deployJob)
	d.Executable = putFile(t, root+"/bin/deep/tool", "#!/usr/bin/env sh\n", 0o755)
	d.Files = []string{putFile(t, root+"/conf", "", 0o644)}
	return root, d
}

func TestAReplacedFileHasAnotherPin(t *testing.T) {
	t.Parallel()
	root, d := jobOnDisk(t)
	args := []string{putFile(t, root+"/arg", "a", 0o644), "word"}
	last, err := d.pins(args)
	check(t, err)
	if len(last) != 2 {
		t.Error(last)
	}
	for _, name := range []string{"arg", "conf"} {
		putFile(t, root+"/"+name, "b", 0o644)
		now, err := d.pins(args)
		check(t, err)
		if reflect.DeepEqual(last, now) {
			t.Errorf("%s has the same pin", name)
		}
		last = now
	}
}

func TestJobFilesOthersCanChangeAreRefused(t *testing.T) {
	t.Parallel()
	root, d := jobOnDisk(t)
	files := func(args ...string) error { _, err := d.checkFiles(args, me()); return err }
	check(t, files())
	for path, usual := range map[string]os.FileMode{"bin/deep/tool": 0o755, "bin/deep": 0o755, "bin": 0o755, "conf": 0o644} {
		for _, open := range []os.FileMode{0o020, 0o002} {
			check(t, os.Chmod(root+"/"+path, usual|open))
			wantError(t, files(), "writable by others")
		}
		check(t, os.Chmod(root+"/"+path, usual))
		check(t, files())
	}
	if _, err := d.checkFiles(nil, me()+1); err == nil {
		t.Error("someone else's files are accepted")
	}
	check(t, os.Remove(root+"/conf"))
	wantError(t, files(), "conf")
	check(t, os.Mkdir(root+"/conf", 0o755))
	wantError(t, files(), "regular file")

	// Symlinks are resolved first.
	putFile(t, root+"/open/conf", "", 0o644)
	d.Files = []string{putLink(t, root+"/open/conf", root+"/link")}
	check(t, files())
	open := root + "/open"
	check(t, os.Chmod(open, 0o777))
	wantError(t, files(), "writable by others")
	// A good file behind a link that others can point elsewhere.
	putFile(t, root+"/good", "", 0o644)
	d.Files = []string{putLink(t, root+"/good", open+"/good")}
	wantError(t, files(), "symlink")

	// The interpreter, the folder and arguments.
	d.Files = nil
	wantError(t, files("--file="+open+"/new"), "by others")
	wantError(t, files(open), "by others")
	check(t, unix.Mkfifo(root+"/fifo", 0o700)) // Opening this one would block.
	usual := d.Executable
	d.Executable = root + "/fifo"
	wantError(t, files(), "not a regular file")
	d.Executable, d.Cwd = usual, open
	wantError(t, files(), "writable by others")
	d.Cwd = "/"
	putFile(t, open+"/sh", "", 0o755)
	putFile(t, usual, "#!"+open+"/sh\n", 0o755)
	wantError(t, files(), "writable by others")
}

func TestInstallingChecksAndReplaces(t *testing.T) {
	t.Parallel()
	root := tempDir(t)
	file, dir := root+"/new.toml", root+"/jobs"
	names := func(want ...string) {
		t.Helper()
		if got, err := JobNames(dir); err != nil || !slices.Equal(got, want) {
			t.Error(got, err)
		}
	}
	names()
	// The first line makes the file a script that installs itself.
	text := "#!/usr/bin/workfort-sudo-approver install-job" + deployJob
	putFile(t, file, text, 0o644)
	add := func() error {
		d, text, err := CheckJobFile(file, me())
		if err != nil {
			return err
		}
		return InstallJob(d, text, dir, me())
	}
	check(t, add())
	names("deploy")
	first, err := loadJob(dir, "deploy", me())
	check(t, err)
	check(t, add())
	second, err := loadJob(dir, "deploy", me())
	check(t, err)
	if first.sha256 != second.sha256 || first.version == second.version {
		t.Error(first.version, second.version)
	}
	m, err := stat(dir + "/deploy.toml")
	check(t, err)
	if want := fmt.Sprintf("%s:%d:%d.%d", second.sha256, m.Ino, m.Ctim.Sec, m.Ctim.Nsec); second.version != want {
		t.Error(second.version, want)
	}
	putFile(t, file, strings.Replace(text, "/usr/bin/true", "/no/such", 1), 0o644)
	wantError(t, add(), "")
	if now, err := loadJob(dir, "deploy", me()); err != nil || now.sha256 != first.sha256 {
		t.Error(err)
	}
	check(t, os.Rename(dir+"/deploy.toml", dir+"/other.toml"))
	_, err = loadJob(dir, "other", me())
	wantError(t, err, "has the job deploy")
	check(t, os.Chmod(dir+"/other.toml", 0o666))
	_, err = loadJob(dir, "other", me())
	wantError(t, err, "by others")
	wantError(t, RemoveJob("../new", dir), "")
	check(t, RemoveJob("other", dir))
	names()
}

func TestTheExamplesInTheDocsAreJobFiles(t *testing.T) {
	t.Parallel()
	docs, err := os.ReadFile("../../../../docs/sudo-approver.md")
	check(t, err)
	var names []string
	for _, part := range strings.Split(string(docs), "```toml\n") {
		if strings.HasPrefix(part, "#!/usr/bin/workfort-sudo-approver") {
			text, _, _ := strings.Cut(part, "```")
			names = append(names, mustParse(t, text).Name)
		}
	}
	if !slices.Equal(names, []string{"deploy", "pulumi-up"}) {
		t.Error(names)
	}
}

// Keys and devices.

func newTestKeyUnit(t *testing.T) *signingKey {
	t.Helper()
	b, err := generateKey()
	check(t, err)
	k, err := signingKeyFrom(b)
	check(t, err)
	return k
}

func TestASignatureCountsForItsKeyAndMessageOnly(t *testing.T) {
	t.Parallel()
	a, b, message := newTestKeyUnit(t), newTestKeyUnit(t), []byte("message")
	signature, err := a.sign(message)
	check(t, err)
	if !verify(algorithm, a.public, message, signature) {
		t.Error("the signature doesn't count")
	}
	if verify(algorithm, a.public, []byte("massage"), signature) || verify(algorithm, b.public, message, signature) ||
		verify("none", a.public, message, signature) || verify("", a.public, message, signature) ||
		verify(algorithm, a.public, message, nil) || verify(algorithm, a.public, message, append(slices.Clone(signature), 0)) {
		t.Error("a bad signature counts")
	}
	// The same fixed key as in the tests of the Rust approver.
	key, _ := base64.StdEncoding.DecodeString("MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAECul+J75Nbtuy+xor+M9EJN9gmjfGJuHFR0CSb8CkXmphaVIKaIPksB6xMuGB3acA5iUJSFhYdfaFevZ6ewx6oA==")
	signature, _ = base64.StdEncoding.DecodeString("MEUCIQCnLuevulP3tfQDe7aMSKvB+FSu2s/3A+yIJRSKMmtdnQIgNjmIUpGRjnnolLLR7RuWH/f6vYC/SDjTzU+BdumKU3k=")
	if !verify(algorithm, key, []byte("workfort"), signature) || KeyID(key) != "9f0113efd8b1c6c4bdbc61f4a63b4a484b8586da5419b02504dfe9552c34cdac" {
		t.Error("a key of others is not understood")
	}
}

func TestOnlyOneFormOfAPublicKeyIsAccepted(t *testing.T) {
	t.Parallel()
	good := newTestKeyUnit(t).public
	_, err := parseKey(good)
	check(t, err)
	compressed, curve := slices.Clone(good), slices.Clone(good)
	compressed[26] = 2
	curve[22] ^= 1
	for _, bad := range [][]byte{append(slices.Clone(good), 0), good[:90], good[26:], compressed, curve, nil} {
		if _, err := parseKey(bad); err == nil {
			t.Errorf("%x is accepted", bad)
		}
	}
}

func TestAnAdminsKeyStays(t *testing.T) {
	t.Parallel()
	dir := tempDir(t) + "/keys"
	s := &keyStore{dir: dir, trusted: me()}
	first, err := s.of(Account{ann, "ann"})
	check(t, err)
	again, err := s.of(Account{ann, "ann"})
	check(t, err)
	other, err := s.of(Account{ben, "ben"})
	check(t, err)
	if first.id != again.id || first.id == other.id {
		t.Error("wrong keys")
	}
	// The user ID went to another account.
	if now, err := s.of(Account{ann, "eve"}); err != nil || now.id == first.id {
		t.Error("the key passed to another account", err)
	}
	path := fmt.Sprintf("%s/%d.json", dir, ben)
	check(t, os.Chmod(path, 0o644))
	_, err = s.of(Account{ben, "ben"})
	wantError(t, err, "read by others")
	check(t, os.Chmod(path, 0o600))
	check(t, os.WriteFile(path, []byte("{"), 0o600))
	_, err = s.of(Account{ben, "ben"}) // Never replaced because of an error.
	wantError(t, err, "")
}

func TestDevicesAreAddedRemovedAndLogged(t *testing.T) {
	t.Parallel()
	dir, key := tempDir(t), newTestKeyUnit(t)
	d := NewDevices(dir, me())
	empty := func() {
		t.Helper()
		if all, err := d.List(); err != nil || len(all) != 0 {
			t.Error(all, err)
		}
	}
	empty()
	added, err := d.Add("ann", key.public, "ann")
	check(t, err)
	if b, err := added.key(); err != nil || added.KeyID != key.id || !slices.Equal(b, key.public) {
		t.Errorf("%+v %v", added, err)
	}
	_, err = d.Add("ben", key.public, "ben") // One device answers for one account.
	wantError(t, err, "already")
	if found, err := d.find(key.id); err != nil || found == nil || *found != *added {
		t.Errorf("%+v %v", found, err)
	}
	_, err = d.Add("ann", []byte("no key"), "ann")
	wantError(t, err, "")
	check(t, os.Chmod(dir+"/devices.json", 0o666))
	_, err = d.List()
	wantError(t, err, "")
	check(t, os.Chmod(dir+"/devices.json", 0o600))
	_, err = NewDevices(dir, me()+1).List()
	wantError(t, err, "")
	_, err = d.Remove(key.id, "ben")
	check(t, err)
	_, err = d.Remove(key.id, "ben")
	wantError(t, err, "no device")
	empty()
	b, err := os.ReadFile(dir + "/devices.log")
	check(t, err)
	lines := strings.Split(strings.TrimSpace(string(b)), "\n")
	if len(lines) != 2 {
		t.Fatalf("%q", lines)
	}
	for i, want := range [][2]string{{"device_added", "ann"}, {"device_removed", "ben"}} {
		var line object
		check(t, json.Unmarshal([]byte(lines[i]), &line))
		if line["event"] != want[0] || line["by"] != want[1] || line["key_id"] != key.id {
			t.Error(line)
		}
	}
}

func TestAChangedDeviceIsNotUsed(t *testing.T) {
	t.Parallel()
	a, b := newTestKeyUnit(t), newTestKeyUnit(t)
	good := Device{a.id, algorithm, base64.StdEncoding.EncodeToString(a.public), "ann", time.Now(), "ann"}
	_, err := good.key()
	check(t, err)
	other, none := good, good
	other.PublicKey, none.Algorithm = base64.StdEncoding.EncodeToString(b.public), "none"
	for _, bad := range []Device{other, none} {
		if _, err := bad.key(); err == nil {
			t.Errorf("%+v is used", bad)
		}
	}
	for _, bad := range []string{good.PublicKey[:40], good.PublicKey[:60] + "\n" + good.PublicKey[60:], "§"} {
		if _, err := DecodeKey(bad); err == nil {
			t.Errorf("%q is a key", bad)
		}
	}
	if got := Fingerprint("abcdef0123"); got != "abcd ef01 23" {
		t.Error(got)
	}
}

// The wrapper.

func TestOptionsEndAtTheCommand(t *testing.T) {
	t.Parallel()
	text := func(s string) *string { return &s }
	inputs := map[string]string{"a": "b=c", "d": ""}
	for _, c := range []struct {
		args []string
		want asks
	}{
		{[]string{"ls", "--wait", "x"}, asks{action: "submit", argv: []string{"ls", "--wait", "x"}}},
		{[]string{"--", "ls"}, asks{action: "submit", argv: []string{"ls"}}},
		{[]string{"--notify-agent", "a1", "--script", "f.sh", "--", "-x"},
			asks{action: "submit", script: text("f.sh"), argv: []string{"--", "-x"}, notify: text("a1")}},
		{[]string{"--wait", "x"}, asks{action: "wait", id: "x", argv: []string{}}},
		{[]string{"--start-job", "x", "a=b=c", "d="}, asks{action: "start-job", id: "x", inputs: inputs}},
		{[]string{"--notify-agent", "a1", "--start-job", "x", "a=b=c", "d="}, asks{action: "start-job", id: "x", inputs: inputs, notify: text("a1")}},
		{[]string{"--jobs"}, asks{action: "jobs", argv: []string{}}},
		{[]string{"--socket", "/s", "--cancel", "x"}, asks{action: "cancel", id: "x", socket: "/s", argv: []string{}}},
		{[]string{"--wait", "x", "-h"}, asks{action: "help"}},
	} {
		if got, err := parseArgs(c.args); err != nil || !reflect.DeepEqual(got, c.want) {
			t.Errorf("%q: %+v %v", c.args, got, err)
		}
	}
	for _, bad := range [][]string{{"--wait"}, {"--wait", "x", "ls"}, {"--nope", "ls"}, {}, {"--wait", "x", "--cancel", "x"}, {"--jobs", "ls"},
		{"--jobs", "--job-runs"}, {"--jobs", "--start-job", "x"}, {"--start-job"}, {"--start-job", "x", "y"},
		{"--start-job", "x", "a=1", "a=2"}, {"--start-job", "x", "--notify-agent", "a1"}, {"--notify-agent", "a1", "--wait", "x"}} {
		if got, err := parseArgs(bad); err == nil {
			t.Errorf("%q: %+v", bad, got)
		}
	}
	_, err := parseArgs([]string{"echo", "\xff"})
	wantError(t, err, "UTF-8")
	_, err = readScript(putFile(t, tempDir(t)+"/s", "#!/bin/sh\n\xff", 0o644))
	wantError(t, err, "UTF-8")
}

// Messages.

func TestMessagesAreReadStrictly(t *testing.T) {
	t.Parallel()
	for _, bad := range []string{
		``, `[]`, `null`, `"x"`, `{}`, `{"type":"nope"}`, `{"type":null}`, `{"type":"job_list"} x`,
		`{"type":"cancel","id":"a","id":"b"}`, `{"type":"cancel","id":"a","\u0069d":"b"}`, `{"type":"cancel","ID":"a"}`,
		`{"type":"cancel","id":null}`, `{"type":"cancel","id":"\ud800"}`, `{"type":"cancel","id":"\udc00\ud800"}`, `{"type":"cancel","id":"\ud800x"}`,
		"{\"type\":\"cancel\",\"id\":\"\xff\"}", `{"type":"status","id":"a","wait":null}`, `{"type":"status","id":"a","wait":1}`,
		`{"type":"submit","argv":["a",null],"cwd":"/"}`, `{"type":"submit","argv":["a"]}`, `{"type":"submit","argv":null,"cwd":"/"}`,
		`{"type":"output","id":"a","stream":"stdin","offset":0}`, `{"type":"output","id":"a","stream":"stdout","offset":-1}`,
		`{"type":"output","id":"a","stream":"stdout"}`, `{"type":"job_start","job":"a","inputs":{"x":null}}`,
		`{"type":"job_start","job":"a","inputs":null}`, `{"type":"job_switch","job":"a"}`,
	} {
		if r, err := parseRequest([]byte(bad)); err == nil {
			t.Errorf("%s: %+v", bad, r)
		}
	}
	for _, good := range []string{
		`{"type":"submit","argv":["a\ud83d\ude00\\ud800"],"cwd":"/","script":null,"other":1}`, `{"type":"status","id":"a"}`,
		`{"type":"output","id":"a","stream":"stderr","offset":18446744073709551615}`, `{"type":"job_start","job":"a"}`, `{"type":"job_list"}`,
		`{"type":"job_runs","job":null}`, `{"type":"job_runs"}`, `{"type":"job_switch","job":"a","enabled":false}`,
	} {
		r, err := parseRequest([]byte(good))
		if err != nil {
			t.Errorf("%s: %v", good, err)
			continue
		}
		b, err := encode(r)
		check(t, err)
		if again, err := parseRequest(b); err != nil || !reflect.DeepEqual(r, again) {
			t.Errorf("%s: %+v %+v %v", b, r, again, err)
		}
	}
}

// Starting commands.

// launchHere starts argv with a stand-in for sudo that says what it got.
func launchHere(t *testing.T, sudo string) (*child, string, error) {
	t.Helper()
	target, err := newTarget("/bin/sh", "/usr", me())
	check(t, err)
	process := tempDir(t) + "/process"
	c, err := launch{sudo: sudo, user: "root", target: target, args: []string{"a b", ""}, process: process}.command()
	check(t, err)
	started, err := c.start()
	return started, process, err
}

func TestACommandThatCannotStartIsAnError(t *testing.T) {
	t.Parallel()
	_, _, err := launchHere(t, "/no/such/sudo")
	wantError(t, err, "no such file")
}

// inheritable opens a file that programs started from here inherit, unlike those that Go
// opens, under a number that is none of the launcher's own.
func inheritable(t *testing.T, atLeast int) int {
	t.Helper()
	f, err := os.Open("/")
	check(t, err)
	defer f.Close()
	fd, err := unix.FcntlInt(f.Fd(), unix.F_DUPFD, atLeast)
	check(t, err)
	t.Cleanup(func() { unix.Close(fd) })
	flags, err := unix.FcntlInt(uintptr(fd), unix.F_GETFD, 0)
	check(t, err)
	if fd <= fdProcess || flags&unix.FD_CLOEXEC != 0 {
		t.Fatalf("file %d with flags %d wouldn't be inherited", fd, flags)
	}
	return fd
}

func TestACommandInheritsNoOpenFiles(t *testing.T) {
	leaks := []int{inheritable(t, fdProcess+1), inheritable(t, 200)}
	sudo := putFile(t, tempDir(t)+"/sudo", "#!/bin/sh\nls -l /proc/$$/fd\nexit 0\n", 0o755)
	started, _, err := launchHere(t, sudo)
	check(t, err)
	defer started.closePipes()
	out, err := io.ReadAll(started.stdout)
	check(t, err)
	if code, err := started.wait(); err != nil || code != 0 {
		t.Error(code, err)
	}
	// The shell has its script open under a number of its own choice.
	stdin := false
	for line := range strings.Lines(string(out)) {
		left, file, ok := strings.Cut(strings.TrimSpace(line), " -> ")
		if !ok {
			continue // The total.
		}
		number := left[strings.LastIndexByte(left, ' ')+1:]
		stdin = stdin || number == "0" && file == "/dev/null"
		if fd, err := strconv.Atoi(number); err != nil || fd > 2 && file != sudo {
			t.Errorf("the command has file %s, %s (left open here: %v)", number, file, leaks)
		}
	}
	if !stdin {
		t.Errorf("file 0 isn't /dev/null in\n%s", out)
	}
}

// What is used where the kernel can't do it in one call.
func TestOpenFilesAreClosedOneByOne(t *testing.T) {
	// Only files from 200 on, so that the test program's own stay as they are.
	fd := inheritable(t, 200)
	check(t, closeOnExecEach(fd+1))
	flags, err := unix.FcntlInt(uintptr(fd), unix.F_GETFD, 0)
	check(t, err)
	if flags&unix.FD_CLOEXEC != 0 {
		t.Error("a file below the first one was changed")
	}
	check(t, closeOnExecEach(fd))
	flags, err = unix.FcntlInt(uintptr(fd), unix.F_GETFD, 0)
	check(t, err)
	if flags&unix.FD_CLOEXEC == 0 {
		t.Error("the file would be inherited")
	}
}

func TestACommandStartsInACleanProcess(t *testing.T) {
	t.Setenv("SECRET", "x")
	sudo := putFile(t, tempDir(t)+"/sudo", `#!/bin/sh
for a in "$@"; do echo "arg $a"; done
/usr/bin/env | /usr/bin/sort
pwd
umask
echo fds $(ls /proc/self/fd)
grep SigIgn /proc/self/status
cat /proc/$$/stat
exit 7
`, 0o755)
	started, process, err := launchHere(t, sudo)
	check(t, err)
	defer started.closePipes()
	b := make([]byte, 64*1024)
	n := 0
	for {
		got, err := started.stdout.Read(b[n:])
		n += got
		if err != nil {
			break
		}
	}
	code, err := started.wait()
	if err != nil || code != 7 {
		t.Error(code, err)
	}
	out := string(b[:n])
	target, err := newTarget("/bin/sh", "/usr", me())
	check(t, err)
	realSh := target.RunPath
	for _, want := range []string{"arg -n\narg -H\narg -u\narg root\narg --\narg " + realSh + "\narg a b\narg \n", "HOME=/root\n", "LANG=C.UTF-8\n",
		"LOGNAME=root\n", "PATH=" + securePath + "\n", "SHELL=/bin/sh\n", "USER=root\n", "\n/usr\n", "\n0022\n",
		"\nfds 0 1 2 3\n" /* 3 is the folder that ls lists. */} {
		if !strings.Contains(out, want) {
			t.Errorf("no %q in\n%s", want, out)
		}
	}
	// A shell that runs this in the background has it ignore SIGINT and SIGQUIT, which stays so.
	_, ignored, _ := strings.Cut(out, "SigIgn:\t")
	ignored, _, _ = strings.Cut(ignored, "\n")
	if mask, err := strconv.ParseUint(ignored, 16, 64); err != nil || mask&(1<<(unix.SIGPIPE-1)) != 0 {
		t.Errorf("SIGPIPE is ignored: %q", ignored)
	}
	if strings.Contains(out, "SECRET") || strings.Contains(out, "GO") {
		t.Errorf("the environment isn't clean:\n%s", out)
	}
	lines := strings.Split(strings.TrimSpace(out), "\n")
	now, ok := parseStat(lines[len(lines)-1])
	noted, ok2 := storedProcess(process)
	if !ok || !ok2 || now.process != noted || now.pid != started.pid || now.session != started.pid {
		t.Errorf("%+v %+v %+v", now, noted, started)
	}
}
