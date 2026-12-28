// SPDX-License-Identifier: Apache-2.0
//! `sudo-approver-testhost CONFIG SOCKETS`: serves the Rust approver with the
//! made-up accounts of common_test.go. The socket SOCKETS/NAME is for the
//! account NAME, whoever connects.

use std::collections::HashMap;
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::UnixListener;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use sudo_approver::accounts::{Account, Accounts};
use sudo_approver::config::Config;
use sudo_approver::server::connection;
use sudo_approver::service::Service;

struct Fake(HashMap<u32, (&'static str, Vec<&'static str>)>);

impl Accounts for Fake {
    fn by_uid(&self, uid: u32) -> Result<Option<Account>, String> {
        let name = self.0.get(&uid).map(|a| a.0.to_owned());
        Ok(name.map(|name| Account { uid, name }))
    }
    fn by_name(&self, name: &str) -> Result<Option<Account>, String> {
        let uid = self.0.iter().find(|(_, a)| a.0 == name).map(|(uid, _)| *uid);
        let name = name.to_owned();
        Ok(uid.map(|uid| Account { uid, name }))
    }
    fn groups(&self, account: &Account) -> Result<Vec<String>, String> {
        let (_, groups) = self.0.get(&account.uid).ok_or("no such account")?;
        Ok(groups.iter().map(|g| g.to_string()).collect())
    }
    fn group_exists(&self, _: &str) -> Result<bool, String> {
        Ok(true)
    }
    fn direct_use(&self, _: &Account) -> Vec<String> {
        Vec::new()
    }
}

fn main() {
    let mut args = std::env::args().skip(1).map(PathBuf::from);
    let (config, sockets) = (args.next().unwrap(), args.next().unwrap());
    let me = config.metadata().unwrap().uid();
    let named = [
        (4_000_001, "ann", vec!["ann", "wheel"]),
        (4_000_003, "bot", vec!["bot"]),
        (4_000_005, "guest", vec!["guest"]),
    ];
    let mut table = HashMap::from([(0, ("root", vec!["root"])), (me, ("preview", vec!["preview"]))]);
    table.extend(named.iter().map(|(uid, name, groups)| (*uid, (*name, groups.clone()))));
    let config = Config::load(&config, me).unwrap();
    let service = Service::new(config, "pc".into(), Arc::new(Fake(table)), me).unwrap();
    for (uid, name, _) in named {
        let listener = UnixListener::bind(sockets.join(name)).unwrap();
        let service = Arc::clone(&service);
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let service = Arc::clone(&service);
                std::thread::spawn(move || connection(&service, uid, stream));
            }
        });
    }
    println!("ready");
    loop {
        std::thread::sleep(Duration::from_secs(1));
        service.tick();
    }
}
