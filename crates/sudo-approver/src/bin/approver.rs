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
    use std::io::Write;
    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::Arc;

    use sudo_approver::accounts::{Accounts, SystemAccounts};
    use sudo_approver::config::{Config, DEFAULT_CONFIG};
    use sudo_approver::devices::{decode_key, fingerprint, Devices};
    use sudo_approver::keys::key_id;
    use sudo_approver::job_file::Definition;
    use sudo_approver::service::Service;
    use sudo_approver::{client, job_file, server, setup, sync};

    const UNIT: &str = "workfort-sudo-approver.service";
    const USAGE: &str = "\
Usage: workfort-sudo-approver [--config FILE] ACTION

  check             say whether agent accounts have another way to become root,
                    and whether a job file has a mistake
  setup             the first of these, and then enable and start the service
  serve             run the service (systemd does this)

Approved jobs, which the accounts in the job file start, without asking unless
the job says ask_every_time:
  jobs              list them
  runs [NAME]       list the latest runs
  job-off NAME      start no new runs; one in progress goes on
  job-on NAME       allow new runs again
  check-job FILE    check a job file
  install-job FILE  add the job, or replace the one of the same name
  remove-job NAME   remove the job; a run in progress goes on

Devices whose signed answers count on this machine (remote approval):
  device list
  device add USER PUBLIC_KEY   USER is an admin of this machine; WorkFort shows
                               the public key and its fingerprint on the device
  device remove FINGERPRINT

  flow-template ROLE_ID        print the workflow that this machine's instance in
                               Flow needs; ROLE_ID is its approvers' role";

    pub fn run() -> Result<(), String> {
        let mut args = std::env::args().skip(1).peekable();
        let mut path = PathBuf::from(DEFAULT_CONFIG);
        if args.next_if(|a| a == "--config").is_some() {
            path = args.next().ok_or(USAGE)?.into();
        }
        let args: Vec<String> = args.collect();
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        let action = match args[..] {
            [action @ ("check" | "setup" | "serve" | "jobs" | "runs")]
            | [action @ ("runs" | "job-off" | "job-on" | "check-job" | "install-job"
            | "remove-job"), _]
            | [action @ "device", "list"]
            | [action @ "device", "add", _, _]
            | [action @ "device", "remove", _]
            | [action @ "flow-template", _] => action,
            _ => return Err(USAGE.into()),
        };
        if !nix::unistd::geteuid().is_root() {
            return Err("this must run as root".into());
        }
        let config = Config::load(&path, 0)?;
        match action {
            "check" | "setup" | "serve" => {}
            // Works whatever is wrong with the agents' accounts, so that a
            // device can always be removed.
            "device" => return device(&config, &args[1..]),
            "flow-template" => {
                let remote = config.remote.ok_or("the config has no [remote]")?;
                let template = sync::flow_template(&remote, args[1]);
                let json = serde_json::to_string_pretty(&template).map_err(|e| e.to_string())?;
                println!("{json}");
                return Ok(());
            }
            _ => return job(&config, action, args.get(1).map(|v| (*v).to_owned())),
        }
        let rules = |name: &str| setup::sudo_rules(&config.sudo_path, name);
        let problems = setup::problems(&config, &SystemAccounts, 0, &rules);
        if !problems.is_empty() {
            return Err(format!(
                "agents must have no other way to become root. Fix this first:\n  {}",
                problems.join("\n  ")
            ));
        }
        setup::root_can_run(&config.sudo_path)?;
        match action {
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
                // A broken job doesn't start, so the service runs without it.
                let broken: Vec<String> = job_file::names(&config.jobs_dir)?
                    .iter()
                    .filter_map(|name| {
                        let file = job_file::path_of(&config.jobs_dir, name);
                        let why = job_file::load(&config.jobs_dir, name, 0)
                            .and_then(|_| job_file::check(&file, 0))
                            .and_then(|(job, _)| check_account(&config, &job))
                            .err()?;
                        Some(format!("the job {name}: {why}"))
                    })
                    .collect();
                if !broken.is_empty() {
                    return Err(broken.join("\n  "));
                }
                println!("No problem found");
                Ok(())
            }
        }
    }

    /// Who changes the list: the admin who called `sudo`. An approved command of
    /// an agent runs through root's own `sudo`, and is refused.
    fn changed_by(config: &Config) -> Result<String, String> {
        let Ok(uid) = std::env::var("SUDO_UID") else {
            return Ok("root".into());
        };
        let account = uid
            .parse()
            .ok()
            .filter(|uid| *uid != 0)
            .map(|uid| SystemAccounts.by_uid(uid))
            .transpose()?
            .flatten()
            .ok_or("run this yourself, with your own sudo")?;
        if !SystemAccounts
            .groups(&account)?
            .contains(&config.admin_group)
        {
            return Err(format!(
                "{} is not in the group {}",
                account.name, config.admin_group
            ));
        }
        Ok(account.name)
    }

    fn device(config: &Config, args: &[&str]) -> Result<(), String> {
        std::fs::create_dir_all(&config.state_dir)
            .map_err(|e| format!("{}: {e}", config.state_dir.display()))?;
        let devices = Devices::new(&config.state_dir, 0);
        match args {
            ["add", user, public_key] => {
                let by = changed_by(config)?;
                let account = SystemAccounts
                    .by_name(user)?
                    .ok_or_else(|| format!("there is no account {user}"))?;
                if !SystemAccounts
                    .groups(&account)?
                    .contains(&config.admin_group)
                {
                    let group = &config.admin_group;
                    return Err(format!("{user} is not in the group {group}"));
                }
                let key = decode_key(public_key)?;
                println!(
                    "Fingerprint of the key:\n\n  {}\n",
                    fingerprint(&key_id(&key))
                );
                println!("This device will approve commands as root on this machine, as {user}.");
                print!("Does the device itself show the same fingerprint? Type yes to add it: ");
                std::io::stdout().flush().map_err(|e| e.to_string())?;
                let mut reply = String::new();
                std::io::stdin()
                    .read_line(&mut reply)
                    .map_err(|e| e.to_string())?;
                if reply.trim() != "yes" {
                    return Err("nothing was added".into());
                }
                let device = devices.add(&account.name, &key, &by)?;
                println!("Added {}", device.key_id);
            }
            ["remove", id] => {
                let by = changed_by(config)?;
                let id: String = id.split_whitespace().collect();
                let device = devices.remove(&id.to_lowercase(), &by)?;
                println!("Removed {} of {}", device.key_id, device.user);
            }
            _ => {
                for d in devices.list()? {
                    let added = d.added_at.format("%Y-%m-%dT%H:%M:%SZ");
                    println!("{}\t{}\t{added}\tby {}", d.key_id, d.user, d.added_by);
                }
            }
        }
        Ok(())
    }

    /// Whether the account that prepares the job can become root, or is an agent.
    fn check_account(config: &Config, job: &Definition) -> Result<(), String> {
        let Some(preparation) = &job.preparation else {
            return Ok(());
        };
        let rules = |name: &str| setup::sudo_rules(&config.sudo_path, name);
        let name = &preparation.account;
        let problems = setup::preparation_problems(config, &SystemAccounts, name, &rules);
        match problems.is_empty() {
            true => Ok(()),
            false => Err(problems.join("; ")),
        }
    }

    fn job(config: &Config, action: &str, value: Option<String>) -> Result<(), String> {
        let socket = config.socket_path.clone();
        let given = value.clone().unwrap_or_default();
        match action {
            "jobs" => client::print_jobs(socket),
            "runs" => client::print_runs(socket, value),
            "job-off" | "job-on" => {
                client::switch_job(socket, given.clone(), action == "job-on")?;
                println!(
                    "{given} is {}",
                    if action == "job-on" { "on" } else { "off" }
                );
                Ok(())
            }
            "check-job" => {
                let (job, _) = job_file::check(given.as_ref(), 0)?;
                check_account(config, &job)?;
                println!("No problem found in the job {}", job.name);
                Ok(())
            }
            "install-job" => {
                let (job, text) = job_file::check(given.as_ref(), 0)?;
                check_account(config, &job)?;
                job_file::install(&job, &text, &config.jobs_dir, 0)?;
                println!("The job {} is installed", job.name);
                Ok(())
            }
            _ => {
                job_file::remove(&given, &config.jobs_dir)?;
                println!("The job {given} is removed");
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
        let service = Service::new(config, host, Arc::new(SystemAccounts), 0)?;
        let listener = server::bind(&socket)?;
        println!("listening on {}", socket.display());
        if service.remote_config().is_some() {
            let service = std::sync::Arc::clone(&service);
            std::thread::Builder::new()
                .name("flow".into())
                .spawn(move || sync::run(service))
                .map_err(|e| format!("the exchange with Flow can't start: {e}"))?;
        }
        server::serve(service, listener)
    }
}
