// SPDX-License-Identifier: Apache-2.0
//! `workfort-sudo-approver`: the root service behind `workfort-sudo-approve`.

#[cfg(target_os = "linux")]
fn main() {
    if let Err(e) = linux::run() {
        eprintln!("workfort-sudo-approver: {e}");
        std::process::exit(1);
    }
}

#[cfg(not(target_os = "linux"))]
fn main() {
    eprintln!("workfort-sudo-approver runs on Linux only");
    std::process::exit(2);
}

#[cfg(target_os = "linux")]
mod linux {
    use std::path::PathBuf;
    use std::process::Command;

    use sudo_approver::accounts::SystemAccounts;
    use sudo_approver::config::{Config, DEFAULT_CONFIG};
    use sudo_approver::service::Service;
    use sudo_approver::{server, setup};

    const UNIT: &str = "workfort-sudo-approver.service";
    const USAGE: &str = "\
Usage: workfort-sudo-approver [--config FILE] check|setup|serve

  check   say whether agent accounts have another way to become root
  setup   the same, and then enable and start the service
  serve   run the service (systemd does this)";

    pub fn run() -> Result<(), String> {
        let mut args = std::env::args().skip(1).peekable();
        let mut path = PathBuf::from(DEFAULT_CONFIG);
        if args.next_if(|a| a == "--config").is_some() {
            path = args.next().ok_or(USAGE)?.into();
        }
        let action = args.next().ok_or(USAGE)?;
        if args.next().is_some() || !["check", "setup", "serve"].contains(&action.as_str()) {
            return Err(USAGE.into());
        }
        if !nix::unistd::geteuid().is_root() {
            return Err("this must run as root".into());
        }
        let config = Config::load(&path, 0)?;
        let rules = |name: &str| setup::sudo_rules(&config.sudo_path, name);
        let problems = setup::problems(&config, &SystemAccounts, 0, &rules);
        if !problems.is_empty() {
            return Err(format!(
                "agents must have no other way to become root. Fix this first:\n  {}",
                problems.join("\n  ")
            ));
        }
        setup::root_can_run(&config.sudo_path)?;
        match action.as_str() {
            "serve" => serve(config),
            "setup" => {
                let status = Command::new("systemctl")
                    .args(["enable", "--now", UNIT])
                    .status()
                    .map_err(|e| format!("systemctl: {e}"))?;
                if !status.success() {
                    return Err(format!("{UNIT} can't be enabled"));
                }
                println!("{UNIT} is enabled and running");
                Ok(())
            }
            _ => {
                println!("No problem found");
                Ok(())
            }
        }
    }

    fn serve(config: Config) -> Result<(), String> {
        // A panic may leave a change half done: stop, and let systemd start
        // again from what is on disk.
        let report = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            report(info);
            std::process::abort();
        }));
        std::fs::create_dir_all(&config.state_dir)
            .map_err(|e| format!("{}: {e}", config.state_dir.display()))?;
        let _lock = server::lock_state(&config.state_dir)?;
        let host = nix::unistd::gethostname()
            .map_err(|e| format!("the host name: {e}"))?
            .to_string_lossy()
            .into_owned();
        let socket = config.socket_path.clone();
        let service = Service::new(config, host, Box::new(SystemAccounts), 0)?;
        let listener = server::bind(&socket)?;
        println!("listening on {}", socket.display());
        server::serve(service, listener)
    }
}
