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
    use std::sync::Arc;

    use sudo_approver::accounts::SystemAccounts;
    use sudo_approver::config::{Config, DEFAULT_CONFIG};
    use sudo_approver::service::Service;
    use sudo_approver::{client, job_file, server, setup};

    const UNIT: &str = "workfort-sudo-approver.service";
    const USAGE: &str = "\
Usage: workfort-sudo-approver [--config FILE] ACTION

  check             say whether agent accounts have another way to become root,
                    and whether a job file has a mistake
  setup             the first of these, and then enable and start the service
  serve             run the service (systemd does this)

Approved jobs, which the accounts in the job file start without asking:
  jobs              list them
  runs [NAME]       list the latest runs
  job-off NAME      start no new runs; one in progress goes on
  job-on NAME       allow new runs again
  check-job FILE    check a job file
  install-job FILE  add the job, or replace the one of the same name
  remove-job NAME   remove the job; a run in progress goes on";

    pub fn run() -> Result<(), String> {
        let mut args = std::env::args().skip(1).peekable();
        let mut path = PathBuf::from(DEFAULT_CONFIG);
        if args.next_if(|a| a == "--config").is_some() {
            path = args.next().ok_or(USAGE)?.into();
        }
        let action = args.next().ok_or(USAGE)?;
        let value = args.next();
        let known = match action.as_str() {
            "check" | "setup" | "serve" | "jobs" => value.is_none(),
            "runs" => true,
            "job-off" | "job-on" | "check-job" | "install-job" | "remove-job" => value.is_some(),
            _ => false,
        };
        if !known || args.next().is_some() {
            return Err(USAGE.into());
        }
        if !nix::unistd::geteuid().is_root() {
            return Err("this must run as root".into());
        }
        let config = Config::load(&path, 0)?;
        if !["check", "setup", "serve"].contains(&action.as_str()) {
            return job(&config, &action, value);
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
                // A broken job doesn't start, so the service runs without it.
                let broken: Vec<String> = job_file::names(&config.jobs_dir)?
                    .iter()
                    .filter_map(|name| {
                        let file = job_file::path_of(&config.jobs_dir, name);
                        let why = job_file::load(&config.jobs_dir, name, 0)
                            .and_then(|_| job_file::check(&file, 0))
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
                println!("No problem found in the job {}", job.name);
                Ok(())
            }
            "install-job" => {
                let job = job_file::install(given.as_ref(), &config.jobs_dir, 0)?;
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
        server::serve(service, listener)
    }
}
