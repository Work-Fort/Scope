// SPDX-License-Identifier: Apache-2.0
//! Checks that approval is the only way for an agent account to become root.
//!
//! A popup protects nothing when the account has another way in, so neither
//! `setup` nor the service itself goes ahead until this finds no problem.

use std::path::Path;
use std::process::Command;

use crate::accounts::{Account, Accounts};
use crate::config::Config;
use crate::files::{only_changeable_by, SECURE_PATH};

/// Lists an account's `sudo` rules, as `sudo -l -U <account>` prints them.
pub type SudoRules<'a> = &'a dyn Fn(&str) -> Result<String, String>;

/// Asks `sudo` itself, because rules come from many files, groups and aliases.
pub fn sudo_rules(sudo: &Path, account: &str) -> Result<String, String> {
    let output = Command::new(sudo)
        .args(["-n", "-l", "-U", account])
        .env_clear()
        .env("PATH", SECURE_PATH)
        .env("LC_ALL", "C")
        .output()
        .map_err(|e| format!("{}: {e}", sudo.display()))?;
    // The exit code for an account without rules differs between versions, so
    // only the text counts.
    let mut text = String::from_utf8_lossy(&output.stdout).into_owned();
    text.push('\n');
    text.push_str(&String::from_utf8_lossy(&output.stderr));
    Ok(text)
}

/// Fails when root itself can't use `sudo`, which runs every approved command.
/// Otherwise that would look like a command that failed.
pub fn root_can_run(sudo: &Path) -> Result<(), String> {
    let output = Command::new(sudo)
        .args(["-n", "-H", "-u", "root", "--", "/usr/bin/true"])
        .env_clear()
        .env("PATH", SECURE_PATH)
        .env("LC_ALL", "C")
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|e| format!("{}: {e}", sudo.display()))?;
    if output.status.success() {
        return Ok(());
    }
    let why = String::from_utf8_lossy(&output.stderr);
    Err(format!(
        "root can't run commands through sudo: {}",
        why.trim()
    ))
}

/// Everything wrong, one text each. Empty: agents have no other way to root
/// that this can see.
pub fn problems(
    config: &Config,
    accounts: &dyn Accounts,
    trusted_uid: u32,
    rules: SudoRules,
) -> Vec<String> {
    let mut found = Vec::new();
    match accounts.group_exists(&config.admin_group) {
        Ok(true) => {}
        Ok(false) => found.push(format!("the group {} doesn't exist", config.admin_group)),
        Err(e) => found.push(e),
    }
    for path in [&config.wrapper_path, &config.sudo_path] {
        let checked = path
            .canonicalize()
            .map_err(|e| format!("{}: {e}", path.display()))
            .and_then(|real| only_changeable_by(&real, trusted_uid));
        found.extend(checked.err());
    }
    for name in &config.agent_accounts {
        if let Err(e) = agent_problems(config, accounts, name, rules, &mut found) {
            found.push(format!("{name}: {e}"));
        }
    }
    found
}

/// The account that prepares a job, if it is an unprivileged one that no agent
/// is or shares. What the preparation prints is what an admin believes, and its
/// plan is what root then runs, so an agent must not be able to change either.
pub fn preparation_account(
    config: &Config,
    accounts: &dyn Accounts,
    name: &str,
) -> Result<Account, String> {
    let not = |why: String| format!("{name} can't prepare a job: {why}");
    let account = accounts
        .by_name(name)
        .map_err(not)?
        .ok_or_else(|| not("there is no such account".into()))?;
    if account.uid == 0 {
        return Err(not("it is root".into()));
    }
    let groups = accounts.groups(&account).map_err(not)?;
    for agent in &config.agent_accounts {
        let same = |a: Account| a.uid == account.uid;
        let found = accounts.by_name(agent).map_err(not)?;
        if agent == name || found.clone().is_some_and(same) {
            return Err(not(format!("it is the agent account {agent}")));
        }
        // What one of them lets its group change, the other can.
        let Some(agent) = found else { continue };
        let theirs = accounts.groups(&agent).map_err(not)?;
        if let Some(group) = groups.iter().find(|g| theirs.contains(g)) {
            return Err(not(format!(
                "it is in the group {group}, like the agent account {}",
                agent.name
            )));
        }
    }
    if let Some(group) = config.root_group(&groups) {
        return Err(not(format!(
            "it is in the group {group}, which amounts to root"
        )));
    }
    Ok(account)
}

/// The same, if nobody but root can use the account directly either. Checked
/// before each preparation: a key may have been added since the job was installed.
pub fn unused_preparation_account(
    config: &Config,
    accounts: &dyn Accounts,
    name: &str,
) -> Result<Account, String> {
    let account = preparation_account(config, accounts, name)?;
    match accounts.direct_use(&account) {
        found if found.is_empty() => Ok(account),
        found => Err(format!("{name} can't prepare a job: {}", found.join("; "))),
    }
}

/// Like `problems`, for the account that prepares a job.
pub fn preparation_problems(
    config: &Config,
    accounts: &dyn Accounts,
    name: &str,
    rules: SudoRules,
) -> Vec<String> {
    if let Err(e) = unused_preparation_account(config, accounts, name) {
        return vec![e];
    }
    let mut found = Vec::new();
    if let Err(e) = agent_problems(config, accounts, name, rules, &mut found) {
        found.push(format!("{name}: {e}"));
    }
    found
}

fn agent_problems(
    config: &Config,
    accounts: &dyn Accounts,
    name: &str,
    rules: SudoRules,
    found: &mut Vec<String>,
) -> Result<(), String> {
    let account = accounts.by_name(name)?.ok_or("there is no such account")?;
    if account.uid == 0 {
        return Err("it is root".into());
    }
    if accounts.by_uid(account.uid)?.as_ref() != Some(&account) {
        return Err("it shares its user ID with another account".into());
    }
    let groups = accounts.groups(&account)?;
    let mut rest = groups.as_slice();
    while let Some(group) = config.root_group(rest) {
        found.push(format!(
            "{name}: it is in the group {group}, which amounts to root"
        ));
        let at = rest.iter().position(|g| g == group).unwrap_or(0);
        rest = &rest[at + 1..];
    }
    let wrapper = config
        .wrapper_path
        .to_str()
        .ok_or("wrapper_path is not valid UTF-8")?;
    for rule in other_rules(name, wrapper, &rules(name)?)? {
        found.push(format!("{name}: it has another sudo rule: {rule}"));
    }
    Ok(())
}

/// The rules in the output of `sudo -l -U` that allow more than the wrapper.
/// Output that isn't understood is an error, not an empty list.
fn other_rules(name: &str, wrapper: &str, listing: &str) -> Result<Vec<String>, String> {
    let may = format!("User {name} may run the following commands on ");
    let none = format!("User {name} is not allowed to run sudo on ");
    let mut lines = listing.lines();
    let allowed = lines.by_ref().any(|l| l.starts_with(&may));
    if !allowed {
        return if listing.lines().any(|l| l.starts_with(&none)) {
            Ok(Vec::new())
        } else {
            Err(format!("its sudo rules can't be read: {}", listing.trim()))
        };
    }
    let rules: Vec<&str> = lines.map(str::trim).filter(|l| !l.is_empty()).collect();
    if rules.is_empty() {
        return Err("its sudo rules can't be read: the list is empty".into());
    }
    Ok(rules
        .into_iter()
        .filter(|rule| !only_wrapper(rule, wrapper))
        .map(str::to_owned)
        .collect())
}

/// Whether a rule such as `(root) NOPASSWD: /usr/bin/wrapper` allows nothing
/// but the wrapper. Other tags count as more: `SETENV` lets the caller choose
/// what root loads.
fn only_wrapper(rule: &str, wrapper: &str) -> bool {
    let commands = match rule.strip_prefix('(').and_then(|r| r.split_once(") ")) {
        Some((_, commands)) => commands,
        None => return false,
    };
    commands.split(", ").all(|command| {
        let mut command = command.trim();
        while let Some(rest) = ["NOPASSWD: ", "PASSWD: "]
            .iter()
            .find_map(|tag| command.strip_prefix(tag))
        {
            command = rest;
        }
        command == wrapper
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const WRAPPER: &str = "/usr/bin/workfort-sudo-approve";

    fn listed(rules: &str) -> String {
        format!(
            "Matching Defaults entries for bot on pc:\n    env_reset, secure_path=/usr/bin\n\n\
             User bot may run the following commands on pc:\n{rules}"
        )
    }

    #[test]
    fn only_the_wrapper_is_allowed() {
        let other = |rules: &str| other_rules("bot", WRAPPER, &listed(rules)).unwrap();
        assert!(other(&format!("    (root) NOPASSWD: {WRAPPER}\n")).is_empty());
        assert!(other(&format!("    (root) {WRAPPER}\n")).is_empty());
        for rule in [
            "(ALL : ALL) ALL",
            "(ALL) NOPASSWD: ALL",
            "(root) NOPASSWD: /usr/bin/pacman",
            &format!("(root) NOPASSWD: {WRAPPER}, /usr/bin/pacman"),
            &format!("(root) SETENV: {WRAPPER}"),
            &format!("(root) NOPASSWD: {WRAPPER}2"),
            "something new",
        ] {
            assert_eq!(other(&format!("    {rule}\n")).len(), 1, "{rule}");
        }
        assert_eq!(
            other(&format!("    (root) NOPASSWD: {WRAPPER}\n    (ALL) ALL\n")),
            ["(ALL) ALL"]
        );
    }

    #[test]
    fn no_rules_and_unknown_output_differ() {
        let none = "User bot is not allowed to run sudo on pc.\n";
        assert!(other_rules("bot", WRAPPER, none).unwrap().is_empty());
        for unknown in [
            "",
            "sudo: a password is required",
            "User bob is not allowed to run sudo on pc.",
        ] {
            assert!(other_rules("bot", WRAPPER, unknown).is_err(), "{unknown}");
        }
        assert!(other_rules("bot", WRAPPER, &listed("")).is_err());
    }
}
