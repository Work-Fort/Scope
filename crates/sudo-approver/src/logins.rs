// SPDX-License-Identifier: Apache-2.0
//! Whether somebody could use an account directly: with a password, an SSH key,
//! or by changing its home folder.
//!
//! The account that prepares a job says what an admin gets to see, so only this
//! service and root may use it. Whatever can't be found out counts as a problem.

use std::io::Read;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use nix::fcntl::OFlag;

use crate::accounts::Account;
use crate::files::{others_can, trusted_path, SECURE_PATH};

const MAX_KEYS: u64 = 1024 * 1024;

/// Where this machine keeps its accounts and its SSH server.
pub struct Sources {
    pub passwd: PathBuf,
    pub shadow: PathBuf,
    /// The places an SSH server may be in.
    pub sshd: Vec<PathBuf>,
    /// Who may be able to change the SSH server: root.
    pub trusted_uid: u32,
}

impl Default for Sources {
    fn default() -> Self {
        let sshd = SECURE_PATH.split(':').map(|d| Path::new(d).join("sshd"));
        Self {
            passwd: "/etc/passwd".into(),
            shadow: "/etc/shadow".into(),
            sshd: sshd.collect(),
            trusted_uid: 0,
        }
    }
}

/// Everything wrong, one text each. Empty: nobody but root can use the account.
pub fn problems(account: &Account, from: &Sources) -> Vec<String> {
    let home = match local(account, from) {
        Ok(home) => home,
        // Its password and home are elsewhere, so nothing else can be told.
        Err(e) => return vec![e],
    };
    let mut found = Vec::new();
    found.extend(password(account, from).err());
    // Being able to create a missing one counts as well.
    if let Some(how) = others_can(&home, account.uid) {
        found.push(format!(
            "its home folder {} can be {how} by others",
            home.display()
        ));
    }
    if let Some(sshd) = from.sshd.iter().find(|p| p.exists()) {
        let keys = trusted_path(sshd, from.trusted_uid)
            .and_then(|_| ssh_settings(sshd, &account.name))
            .and_then(|settings| ssh_keys(account, &home, &settings));
        found.extend(keys.err());
    }
    found
}

fn read(path: &Path) -> Result<String, String> {
    std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))
}

/// The home folder of an account that this machine itself keeps.
fn local(account: &Account, from: &Sources) -> Result<PathBuf, String> {
    let file = from.passwd.display();
    let text = read(&from.passwd)?;
    let uid = account.uid.to_string();
    let mut mine = None;
    for line in text.lines() {
        let fields: Vec<&str> = line.split(':').collect();
        let named = fields[0] == account.name;
        if !named && fields.get(2) != Some(&uid.as_str()) {
            continue;
        }
        if !named || mine.is_some() {
            return Err(format!("{file} has another entry for it: {}", fields[0]));
        }
        if fields.len() != 7 || fields[2] != uid {
            return Err(format!("its entry in {file} isn't the account in use"));
        }
        mine = Some(PathBuf::from(fields[5]));
    }
    let home = mine.ok_or_else(|| {
        format!("it isn't in {file}: whoever manages it elsewhere could log in as it")
    })?;
    if !home.is_absolute() {
        return Err(format!("its home folder in {file} isn't an absolute path"));
    }
    Ok(home)
}

/// Fails unless its password is locked.
fn password(account: &Account, from: &Sources) -> Result<(), String> {
    let field = |path: &Path| -> Result<Option<String>, String> {
        let text = read(path)?;
        let mut lines = text.lines().map(|l| l.split(':'));
        let line = lines.find_map(|mut l| (l.next() == Some(&account.name)).then_some(l));
        Ok(line.map(|mut rest| rest.next().unwrap_or_default().to_owned()))
    };
    let mut hash = field(&from.passwd)?;
    if hash.as_deref() == Some("x") {
        hash = field(&from.shadow)?;
    }
    match hash {
        None => Err(format!("it isn't in {}", from.shadow.display())),
        Some(hash) if hash.starts_with(['!', '*']) => Ok(()),
        Some(hash) if hash.is_empty() => {
            Err("it needs no password: lock it with usermod -L".into())
        }
        Some(_) => Err("it has a password: lock it with usermod -L".into()),
    }
}

/// What the SSH server would use for this account, as `sshd -T` prints it.
fn ssh_settings(sshd: &Path, name: &str) -> Result<String, String> {
    let failed = |e: &str| {
        format!(
            "whether it has SSH keys can't be found out: {} -T: {}",
            sshd.display(),
            e.trim()
        )
    };
    // Only the user: where the answer depends on the client's address too, sshd
    // says so and fails.
    let output = Command::new(sshd)
        .args(["-T", "-C", &format!("user={name}")])
        .env_clear()
        .env("PATH", SECURE_PATH)
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .output()
        .map_err(|e| failed(&e.to_string()))?;
    if !output.status.success() {
        return Err(failed(&String::from_utf8_lossy(&output.stderr)));
    }
    String::from_utf8(output.stdout).map_err(|_| failed("not valid UTF-8"))
}

/// Fails when the account has SSH keys, or may have some elsewhere.
fn ssh_keys(account: &Account, home: &Path, settings: &str) -> Result<(), String> {
    let setting = |name: &str| {
        settings.lines().find_map(|line| {
            let (key, value) = line.trim().split_once(' ')?;
            key.eq_ignore_ascii_case(name).then(|| value.trim())
        })
    };
    let files = setting("authorizedkeysfile")
        .ok_or("whether it has SSH keys can't be found out: sshd -T names no file for them")?;
    if files.contains(['"', '\\']) {
        return Err(format!(
            "whether it has SSH keys can't be found out: AuthorizedKeysFile is {files}"
        ));
    }
    for file in files.split_whitespace().filter(|f| *f != "none") {
        let path = home.join(expand(file, account, home)?);
        if has_keys(&path)? {
            return Err(format!("it has SSH keys in {}", path.display()));
        }
    }
    if setting("pubkeyauthentication") == Some("no") {
        return Ok(());
    }
    // These accept keys that are in no file here.
    for (name, option) in [
        ("authorizedkeyscommand", "AuthorizedKeysCommand"),
        ("trustedusercakeys", "TrustedUserCAKeys"),
    ] {
        if setting(name).is_some_and(|v| v != "none") {
            return Err(format!(
                "sshd may accept a key for it through {option}: set PubkeyAuthentication no for it, in a Match User block of sshd_config"
            ));
        }
    }
    Ok(())
}

/// Fills in the tokens of `AuthorizedKeysFile`.
fn expand(file: &str, account: &Account, home: &Path) -> Result<String, String> {
    let mut path = String::new();
    let mut chars = file.chars();
    while let Some(c) = chars.next() {
        if c != '%' {
            path.push(c);
            continue;
        }
        match chars.next() {
            Some('%') => path.push('%'),
            Some('h') => path.push_str(&home.to_string_lossy()),
            Some('u') => path.push_str(&account.name),
            Some('U') => path.push_str(&account.uid.to_string()),
            _ => {
                return Err(format!(
                    "whether it has SSH keys can't be found out: AuthorizedKeysFile has {file}"
                ))
            }
        }
    }
    Ok(path)
}

fn has_keys(path: &Path) -> Result<bool, String> {
    let at = |e: std::io::Error| {
        format!(
            "whether it has SSH keys can't be found out: {}: {e}",
            path.display()
        )
    };
    // Nonblocking: the account may have put a FIFO there.
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(OFlag::O_NONBLOCK.bits())
        .open(path);
    let file = match file {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        file => file.map_err(at)?,
    };
    if !file.metadata().map_err(at)?.is_file() {
        return Err(at(std::io::Error::other("not a regular file")));
    }
    let mut data = Vec::new();
    file.take(MAX_KEYS + 1).read_to_end(&mut data).map_err(at)?;
    let is_key = |line: &[u8]| {
        let line = line.trim_ascii();
        !line.is_empty() && !line.starts_with(b"#")
    };
    Ok(data.len() as u64 > MAX_KEYS || data.split(|b| *b == b'\n').any(is_key))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    struct Pc {
        dir: tempfile::TempDir,
        from: Sources,
        account: Account,
    }

    fn mode(path: &Path, mode: u32) {
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
    }

    impl Pc {
        /// An account that nobody can use, on a machine with an SSH server.
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().canonicalize().unwrap();
            let uid = nix::unistd::getuid().as_raw();
            let pc = Self {
                from: Sources {
                    passwd: root.join("passwd"),
                    shadow: root.join("shadow"),
                    sshd: vec![root.join("none"), root.join("sshd")],
                    trusted_uid: uid,
                },
                account: Account {
                    uid,
                    name: "preview".into(),
                },
                dir,
            };
            fs::create_dir_all(pc.path("home/.ssh")).unwrap();
            mode(&pc.path("home"), 0o700);
            pc.passwd("x");
            pc.shadow("!");
            pc.sshd(
                "authorizedkeysfile .ssh/authorized_keys .ssh/authorized_keys2",
                0,
            );
            pc
        }
        fn path(&self, name: &str) -> PathBuf {
            self.dir.path().canonicalize().unwrap().join(name)
        }
        fn passwd(&self, password: &str) {
            let (uid, home) = (self.account.uid, self.path("home"));
            let line = format!("preview:{password}:{uid}:100::{}:/bin/sh\n", home.display());
            fs::write(
                &self.from.passwd,
                format!("root:x:0:0::/root:/bin/sh\n{line}"),
            )
            .unwrap();
        }
        fn shadow(&self, hash: &str) {
            let text = format!("root:$6$x:1::::::\npreview:{hash}:1::::::\n");
            fs::write(&self.from.shadow, text).unwrap();
        }
        /// An SSH server with these settings, which fails if asked otherwise.
        fn sshd(&self, settings: &str, code: i32) {
            let text = format!(
                "#!/bin/sh\n[ \"$*\" = '-T -C user=preview' ] || exit 9\ncat <<'EOF'\nport 22\n{settings}\nEOF\necho 'no hostkeys' >&2\nexit {code}\n"
            );
            // Renamed into place: another test may be starting a program, which
            // would keep the file busy.
            fs::write(self.path("sshd.new"), text).unwrap();
            mode(&self.path("sshd.new"), 0o755);
            fs::rename(self.path("sshd.new"), self.path("sshd")).unwrap();
        }
        fn problems(&self) -> Vec<String> {
            problems(&self.account, &self.from)
        }
        fn refused(&self, why: &str) {
            let found = self.problems();
            assert!(
                found.len() == 1 && found[0].contains(why),
                "{why}: {found:?}"
            );
        }
        fn fine(&self) {
            assert_eq!(self.problems(), [""; 0]);
        }
    }

    #[test]
    fn only_a_locked_local_account_is_fine() {
        let pc = Pc::new();
        pc.fine();
        for locked in ["*", "!!", "!$6$salt$hash", "!*"] {
            pc.shadow(locked);
            pc.fine();
        }
        for usable in ["$6$salt$hash", "$y$j9T$x", ""] {
            pc.shadow(usable);
            pc.refused("password");
        }
        pc.shadow("!");
        for usable in ["", "$1$old"] {
            pc.passwd(usable);
            pc.refused("password");
        }
        pc.passwd("*");
        pc.fine();
        pc.passwd("x");
        fs::write(&pc.from.shadow, "root:*:1::::::\n").unwrap();
        pc.refused("isn't in");
        fs::remove_file(&pc.from.shadow).unwrap();
        pc.refused("shadow");
        pc.shadow("!");

        let known = fs::read_to_string(&pc.from.passwd).unwrap();
        fs::write(&pc.from.passwd, "root:x:0:0::/root:/bin/sh\n").unwrap();
        pc.refused("elsewhere");
        let twin = format!("{known}twin:x:{}:1::/:/bin/sh\n", pc.account.uid);
        fs::write(&pc.from.passwd, twin).unwrap();
        pc.refused("another entry for it: twin");
    }

    #[test]
    fn keys_are_looked_for_where_sshd_does() {
        let pc = Pc::new();
        let keys = pc.path("home/.ssh/authorized_keys2");
        fs::write(&keys, "# none\n\n").unwrap();
        pc.fine();
        fs::write(&keys, "# one\nssh-ed25519 AAAA me\n").unwrap();
        pc.refused("SSH keys in");
        // Only the places that count.
        let etc = pc.path("etc");
        fs::create_dir(&etc).unwrap();
        pc.sshd(&format!("AuthorizedKeysFile {}/%u", etc.display()), 0);
        pc.fine();
        fs::write(etc.join("preview"), "ssh-ed25519 AAAA me\n").unwrap();
        pc.refused("etc/preview");
        pc.sshd("authorizedkeysfile %h/.ssh/authorized_keys2", 0);
        pc.refused("SSH keys in");
        fs::remove_file(&keys).unwrap();
        pc.fine();
        nix::unistd::mkfifo(&keys, nix::sys::stat::Mode::S_IRWXU).unwrap();
        pc.refused("not a regular file");
        pc.sshd("authorizedkeysfile none", 0);
        pc.fine();
    }

    #[test]
    fn what_sshd_does_not_say_is_a_problem() {
        let pc = Pc::new();
        for (settings, code) in [
            ("authorizedkeysfile none", 255),
            ("passwordauthentication no", 0),
            ("authorizedkeysfile /keys/%k", 0),
            ("authorizedkeysfile \"/a b/keys\"", 0),
        ] {
            pc.sshd(settings, code);
            pc.refused("can't be found out");
        }
        for elsewhere in [
            "authorizedkeyscommand /bin/keys",
            "trustedusercakeys /ca.pub",
        ] {
            let settings = format!("authorizedkeysfile none\n{elsewhere}");
            pc.sshd(&settings, 0);
            pc.refused("PubkeyAuthentication no");
            pc.sshd(&format!("{settings}\npubkeyauthentication no"), 0);
            pc.fine();
        }
        pc.sshd(
            "authorizedkeysfile none\nauthorizedkeyscommand none\ntrustedusercakeys none",
            0,
        );
        pc.fine();
        mode(&pc.path("sshd"), 0o777);
        pc.refused("writable by others");
        fs::remove_file(pc.path("sshd")).unwrap();
        pc.fine();
    }

    #[test]
    fn nobody_else_can_change_the_home() {
        let pc = Pc::new();
        for open in [0o770, 0o702, 0o1777] {
            mode(&pc.path("home"), open);
            pc.refused("home folder");
        }
        fs::remove_dir_all(pc.path("home")).unwrap();
        pc.fine();
        mode(&pc.path(""), 0o777);
        // The fake sshd is in there too.
        fs::remove_file(pc.path("sshd")).unwrap();
        pc.refused("can be created by others");
        mode(&pc.path(""), 0o755);
    }
}
