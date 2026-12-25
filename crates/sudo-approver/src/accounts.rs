// SPDX-License-Identifier: Apache-2.0
//! Linux accounts and their current groups.

use std::ffi::CString;

use crate::logins;
use nix::unistd::{getgrouplist, Gid, Group, Uid, User};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Account {
    pub uid: u32,
    pub name: String,
}

/// Looks accounts up on the machine. Nothing is cached: each call asks again,
/// so that a removed group membership counts at once.
pub trait Accounts: Send + Sync {
    fn by_uid(&self, uid: u32) -> Result<Option<Account>, String>;
    fn by_name(&self, name: &str) -> Result<Option<Account>, String>;
    /// The names of all groups the account is in now, its primary one included.
    fn groups(&self, account: &Account) -> Result<Vec<String>, String>;
    fn group_exists(&self, name: &str) -> Result<bool, String>;
    /// How someone other than root could use the account directly, one text for
    /// each way. Whatever can't be found out counts as one.
    fn direct_use(&self, account: &Account) -> Vec<String>;
}

/// The accounts of this machine, through NSS.
pub struct SystemAccounts;

impl Accounts for SystemAccounts {
    fn by_uid(&self, uid: u32) -> Result<Option<Account>, String> {
        let user = User::from_uid(Uid::from_raw(uid)).map_err(|e| format!("user {uid}: {e}"))?;
        Ok(user.map(|u| Account {
            uid: u.uid.as_raw(),
            name: u.name,
        }))
    }

    fn by_name(&self, name: &str) -> Result<Option<Account>, String> {
        let user = User::from_name(name).map_err(|e| format!("user {name}: {e}"))?;
        Ok(user.map(|u| Account {
            uid: u.uid.as_raw(),
            name: u.name,
        }))
    }

    fn groups(&self, account: &Account) -> Result<Vec<String>, String> {
        let fail = |e: String| format!("groups of {}: {e}", account.name);
        let user = User::from_name(&account.name)
            .map_err(|e| fail(e.to_string()))?
            .filter(|u| u.uid.as_raw() == account.uid)
            .ok_or_else(|| fail("no such account".into()))?;
        let name = CString::new(user.name).map_err(|e| fail(e.to_string()))?;
        let gids: Vec<Gid> = getgrouplist(&name, user.gid).map_err(|e| fail(e.to_string()))?;
        let mut names = Vec::with_capacity(gids.len());
        for gid in gids {
            // A group without a name can't be one of those we look for, except
            // root's, whatever it is called.
            if gid.as_raw() == 0 {
                names.push("root".to_owned());
            }
            let group = Group::from_gid(gid).map_err(|e| fail(e.to_string()))?;
            names.push(group.map_or_else(|| format!("#{gid}"), |g| g.name));
        }
        Ok(names)
    }

    fn group_exists(&self, name: &str) -> Result<bool, String> {
        Group::from_name(name)
            .map(|g| g.is_some())
            .map_err(|e| format!("group {name}: {e}"))
    }

    fn direct_use(&self, account: &Account) -> Vec<String> {
        logins::problems(account, &logins::Sources::default())
    }
}
