// SPDX-License-Identifier: Apache-2.0
//! The root-owned config file.
//!
//! It stays a file, and is never changed through the socket: it is the security
//! boundary, so nothing that talks to the service may loosen it.

use std::path::{Path, PathBuf};

use serde::Deserialize;

use crate::files;

pub const DEFAULT_CONFIG: &str = "/etc/workfort/sudo-approver.toml";

/// Groups whose members can become root without asking anyone. `input` and
/// `uinput` are here because they allow clicking Approve by injecting input.
pub const ROOT_GROUPS: &[&str] = &[
    "root",
    "wheel",
    "sudo",
    "admin",
    "docker",
    "libvirt",
    "disk",
    "lxd",
    "incus",
    "incus-admin",
    "kmem",
    "mem",
    "shadow",
    "staff",
    "input",
    "uinput",
];

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    /// The file that this was loaded from, as an absolute path. Not a setting.
    #[serde(skip)]
    pub loaded_from: Option<PathBuf>,
    /// The group whose members approve: `wheel` on Arch, `sudo` on Debian.
    pub admin_group: String,
    /// The accounts that may ask. Nobody else can.
    pub agent_accounts: Vec<String>,
    #[serde(default = "default_socket")]
    pub socket_path: PathBuf,
    /// Absent: requests don't expire.
    #[serde(default)]
    pub expires_after_seconds: Option<u64>,
    /// Unanswered requests one account may have.
    #[serde(default = "default_open")]
    pub max_open_requests: usize,
    /// New requests one account may make within `request_window_seconds`,
    /// whatever became of them.
    #[serde(default = "default_requests")]
    pub max_requests_per_window: usize,
    #[serde(default = "default_window")]
    pub request_window_seconds: u64,
    /// The longest command, in characters, that may be approved on the
    /// notification itself. 0: every request needs the Review window.
    #[serde(default = "default_inline")]
    pub inline_approve_max_length: usize,
    /// More groups that no agent account may be in.
    #[serde(default)]
    pub forbidden_groups: Vec<String>,
    #[serde(default = "default_state")]
    pub state_dir: PathBuf,
    /// The job files: commands that listed accounts may start without asking.
    #[serde(default = "default_jobs")]
    pub jobs_dir: PathBuf,
    /// Where the preparation of a job writes its plan. Root's, and everyone may
    /// pass through.
    #[serde(default = "default_plans")]
    pub plans_dir: PathBuf,
    /// How long a job that ran out of time has to end by itself, before it is
    /// killed.
    #[serde(default = "default_job_stop")]
    pub job_stop_seconds: u64,
    /// The only command an agent account may have a `sudo` rule for.
    #[serde(default = "default_wrapper")]
    pub wrapper_path: PathBuf,
    /// Commands run through `sudo` as root, so that the machine's sudoers
    /// logging (`log_subcmds`) covers them.
    #[serde(default = "default_sudo")]
    pub sudo_path: PathBuf,
    /// Whether an admin's click at this machine answers its requests. Off on a
    /// server that takes only signed answers through Flow.
    #[serde(default = "default_local")]
    pub local_approval: bool,
    /// Signed answers from approvers' devices, through Flow. Absent: none.
    #[serde(default)]
    pub remote: Option<RemoteConfig>,
}

/// The way to Flow. The machine only connects out, as itself.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RemoteConfig {
    /// Names this machine to approvers. No two machines may share it.
    pub machine_id: String,
    /// Flow's base URL.
    pub flow_url: String,
    /// This machine's own workflow instance, which holds only its requests.
    pub flow_instance: String,
    /// What the IDs of the instance's steps start with. `flow-template` prints
    /// a workflow with the default.
    #[serde(default)]
    pub step_id_prefix: Option<String>,
    /// A bearer token: an OIDC access token or a Flow API key. Read again for
    /// each connection, so that something else can renew it.
    #[serde(default)]
    pub token_file: Option<PathBuf>,
    /// A client certificate and its key, in PEM, instead of or with a token.
    #[serde(default)]
    pub client_cert_file: Option<PathBuf>,
    #[serde(default)]
    pub client_key_file: Option<PathBuf>,
    /// CA certificates for Flow, in PEM, instead of the machine's own.
    #[serde(default)]
    pub ca_file: Option<PathBuf>,
}

impl RemoteConfig {
    /// The ID of one of the workflow's steps.
    pub fn step_id(&self, step: &str) -> String {
        match &self.step_id_prefix {
            Some(prefix) => format!("{prefix}{step}"),
            None => format!("stp_sudo_{}_{step}", self.machine_id),
        }
    }

    fn validate(&self) -> Result<(), String> {
        let word = |s: &str, more: &str| {
            !s.is_empty()
                && s.len() <= 100
                && s.chars()
                    .all(|c| c.is_ascii_alphanumeric() || more.contains(c))
        };
        if !word(&self.machine_id, "-_.") {
            return Err("remote.machine_id must be letters, digits, '-', '_' and '.'".into());
        }
        if !word(&self.flow_instance, "-_") {
            return Err("remote.flow_instance must be the ID of a Flow instance".into());
        }
        if self
            .step_id_prefix
            .as_ref()
            .is_some_and(|p| !word(p, "-_."))
        {
            return Err("remote.step_id_prefix must be letters, digits, '-', '_' and '.'".into());
        }
        // Anything else would send the credentials in the clear.
        let secure = self.flow_url.strip_prefix("https://");
        let local = ["http://127.0.0.1:", "http://[::1]:"]
            .iter()
            .find_map(|p| self.flow_url.strip_prefix(p));
        if !secure
            .or(local)
            .is_some_and(|rest| !rest.is_empty() && !rest.contains(['?', '#', '@', ' ']))
        {
            return Err("remote.flow_url must start with https://".into());
        }
        if self.client_cert_file.is_some() != self.client_key_file.is_some() {
            return Err(
                "remote.client_cert_file and remote.client_key_file belong together".into(),
            );
        }
        if self.token_file.is_none() && self.client_cert_file.is_none() {
            return Err("remote needs token_file or client_cert_file".into());
        }
        let files = [
            &self.token_file,
            &self.client_cert_file,
            &self.client_key_file,
            &self.ca_file,
        ];
        if files.into_iter().flatten().any(|p| !p.is_absolute()) {
            return Err("the files in remote must be absolute paths".into());
        }
        Ok(())
    }
}

/// Where the service listens unless the config says otherwise.
pub fn default_socket() -> PathBuf {
    "/run/workfort-sudo-approver/approver.sock".into()
}
fn default_local() -> bool {
    true
}
fn default_open() -> usize {
    5
}
fn default_requests() -> usize {
    10
}
fn default_window() -> u64 {
    600
}
fn default_inline() -> usize {
    80
}
fn default_state() -> PathBuf {
    "/var/lib/workfort-sudo-approver".into()
}
fn default_jobs() -> PathBuf {
    "/etc/workfort/sudo-jobs".into()
}
fn default_plans() -> PathBuf {
    "/run/workfort-sudo-approver/plans".into()
}
fn default_job_stop() -> u64 {
    10
}
fn default_wrapper() -> PathBuf {
    "/usr/bin/workfort-sudo-approve".into()
}
fn default_sudo() -> PathBuf {
    "/usr/bin/sudo".into()
}

impl Config {
    /// Reads the file, which only `trusted_uid` (root) may be able to change.
    pub fn load(path: &Path, trusted_uid: u32) -> Result<Self, String> {
        let at = |e: String| format!("{}: {e}", path.display());
        let real = path.canonicalize().map_err(|e| at(e.to_string()))?;
        files::only_changeable_by(&real, trusted_uid).map_err(at)?;
        let text = std::fs::read_to_string(&real).map_err(|e| at(e.to_string()))?;
        let mut config = Self::parse(&text).map_err(at)?;
        config.loaded_from = Some(std::path::absolute(path).map_err(|e| at(e.to_string()))?);
        Ok(config)
    }

    pub fn parse(text: &str) -> Result<Self, String> {
        let config: Self = toml::from_str(text).map_err(|e| e.to_string())?;
        config.validate()?;
        Ok(config)
    }

    fn validate(&self) -> Result<(), String> {
        let blank = |s: &String| s.is_empty() || s.trim() != s;
        if blank(&self.admin_group) {
            return Err("admin_group must name the machine's admin group".into());
        }
        if self.agent_accounts.is_empty() || self.agent_accounts.iter().any(blank) {
            return Err("agent_accounts must list at least one account".into());
        }
        if self.forbidden_groups.iter().any(blank) {
            return Err("forbidden_groups has an empty name".into());
        }
        if self.max_open_requests == 0 || self.max_open_requests > 100 {
            return Err("max_open_requests must be between 1 and 100".into());
        }
        if self.max_requests_per_window == 0 || self.max_requests_per_window > 1000 {
            return Err("max_requests_per_window must be between 1 and 1000".into());
        }
        if self.request_window_seconds == 0 || self.request_window_seconds > 86_400 {
            return Err("request_window_seconds must be between 1 and 86400".into());
        }
        if self.inline_approve_max_length > 200 {
            return Err("inline_approve_max_length must be 200 or less".into());
        }
        if self.job_stop_seconds > 300 {
            return Err("job_stop_seconds must be 300 or less".into());
        }
        // Also keeps the expiry time in range.
        if matches!(self.expires_after_seconds, Some(s) if s == 0 || s > 366 * 86_400) {
            return Err("expires_after_seconds must be between 1 and 31622400".into());
        }
        match &self.remote {
            Some(remote) => remote.validate()?,
            None if !self.local_approval => {
                return Err("without local_approval, nobody could answer: set up remote".into())
            }
            None => {}
        }
        for (name, path) in [
            ("socket_path", &self.socket_path),
            ("state_dir", &self.state_dir),
            ("jobs_dir", &self.jobs_dir),
            ("plans_dir", &self.plans_dir),
            ("wrapper_path", &self.wrapper_path),
            ("sudo_path", &self.sudo_path),
        ] {
            if !path.is_absolute() {
                return Err(format!("{name} must be an absolute path"));
            }
        }
        Ok(())
    }

    /// The first of `groups` that amounts to root.
    pub fn root_group<'a>(&self, groups: &'a [String]) -> Option<&'a String> {
        groups.iter().find(|g| {
            **g == self.admin_group
                || ROOT_GROUPS.contains(&g.as_str())
                || self.forbidden_groups.contains(g)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn required_settings_and_unknown_ones_fail() {
        for bad in [
            "",
            "admin_group = \"wheel\"",
            "agent_accounts = [\"a\"]",
            "admin_group = \"\"\nagent_accounts = [\"a\"]",
            "admin_group = \"wheel\"\nagent_accounts = []",
            "admin_group = \"wheel\"\nagent_accounts = [\"a\"]\nadmin_grop = 1",
            "admin_group = \"wheel\"\nagent_accounts = [\"a\"]\nmax_open_requests = 0",
            "admin_group = \"wheel\"\nagent_accounts = [\"a\"]\nmax_requests_per_window = 0",
            "admin_group = \"wheel\"\nagent_accounts = [\"a\"]\nrequest_window_seconds = 0",
            "admin_group = \"wheel\"\nagent_accounts = [\"a\"]\nexpires_after_seconds = 0",
            "admin_group = \"wheel\"\nagent_accounts = [\"a\"]\nsocket_path = \"x.sock\"",
        ] {
            assert!(Config::parse(bad).is_err(), "{bad}");
        }
        let c = Config::parse("admin_group = \"wheel\"\nagent_accounts = [\"a\"]").unwrap();
        assert_eq!(c.expires_after_seconds, None);
    }

    #[test]
    fn remote_approval_needs_a_machine_and_a_safe_way_to_flow() {
        let base = "admin_group = \"wheel\"\nagent_accounts = [\"a\"]\n";
        let good = [
            "machine_id = \"web-1\"",
            "flow_url = \"https://flow.example\"",
            "flow_instance = \"ins_1\"",
            "token_file = \"/etc/t\"",
        ];
        let parse = |lines: &[&str]| {
            Config::parse(&format!(
                "{base}local_approval = false\n[remote]\n{}",
                lines.join("\n")
            ))
        };
        let remote = parse(&good).unwrap().remote.unwrap();
        assert_eq!(remote.step_id("waiting"), "stp_sudo_web-1_waiting");
        for (at, bad) in [
            (0, "machine_id = \"\""),
            (0, "machine_id = \"a b\""),
            (1, "flow_url = \"http://flow.example\""),
            (1, "flow_url = \"http://127.0.0.1.example\""),
            (1, "flow_url = \"https://user@flow.example\""),
            (1, "flow_url = \"https://\""),
            (2, "flow_instance = \"a/../b\""),
            (3, ""),
            (3, "token_file = \"t\""),
            (3, "client_cert_file = \"/c\""),
            (3, "token_file = \"/t\"\nuser = \"x\""),
        ] {
            let mut lines = good;
            lines[at] = bad;
            assert!(parse(&lines).is_err(), "{bad}");
        }
        assert!(Config::parse(&format!("{base}local_approval = false")).is_err());
    }

    #[test]
    fn the_example_has_no_usable_defaults() {
        let example = include_str!("../linux/sudo-approver.example.toml");
        assert!(Config::parse(example).is_err());
    }

    #[test]
    fn a_file_others_can_change_is_refused() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("c.toml");
        std::fs::write(&path, "admin_group = \"wheel\"\nagent_accounts = [\"a\"]").unwrap();
        let me = nix::unistd::getuid().as_raw();
        assert_eq!(
            Config::load(&path, me).unwrap().loaded_from,
            Some(path.clone())
        );
        assert!(Config::load(&path, me + 1).is_err());
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o666)).unwrap();
        assert!(Config::load(&path, me).is_err());
    }
}
