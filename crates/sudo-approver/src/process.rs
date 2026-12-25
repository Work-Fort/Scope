// SPDX-License-Identifier: Apache-2.0
//! The processes of a job, found through `/proc`, so that a run can be stopped
//! as a whole and recognised again after a restart of the service.

use std::collections::HashSet;
use std::time::{Duration, Instant};

use nix::sys::signal::{kill, Signal};
use nix::unistd::Pid;

/// A process that can't be confused with a later one of the same number.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Process {
    pid: i32,
    /// When it started, in clock ticks since the machine did.
    start: u64,
}

#[derive(Debug)]
struct Entry {
    process: Process,
    parent: i32,
    session: i32,
    ended: bool,
}

/// Reads a line of `/proc/<pid>/stat`.
fn parse(stat: &str) -> Option<Entry> {
    // The name is in parentheses, and may have some and spaces itself.
    let pid = stat.split(' ').next()?.parse().ok()?;
    let rest: Vec<&str> = stat[stat.rfind(')')? + 1..].split_whitespace().collect();
    Some(Entry {
        process: Process {
            pid,
            start: rest.get(19)?.parse().ok()?,
        },
        parent: rest.get(1)?.parse().ok()?,
        session: rest.get(3)?.parse().ok()?,
        ended: matches!(*rest.first()?, "Z" | "X" | "x"),
    })
}

fn all() -> std::io::Result<Vec<Entry>> {
    let mut found = Vec::new();
    for entry in std::fs::read_dir("/proc")? {
        let name = entry?.file_name();
        let Some(pid) = name.to_str().and_then(|n| n.parse::<i32>().ok()) else {
            continue;
        };
        // One that has ended meanwhile is gone.
        found.extend(read(pid));
    }
    Ok(found)
}

fn read(pid: i32) -> Option<Entry> {
    let stat = std::fs::read(format!("/proc/{pid}/stat")).ok()?;
    parse(&String::from_utf8_lossy(&stat))
}

impl Process {
    pub fn find(pid: u32) -> Option<Self> {
        Some(read(i32::try_from(pid).ok()?)?.process)
    }

    /// The process that wrote this copy of its own `/proc/self/stat`.
    pub fn from_stat(stat: &str) -> Option<Self> {
        parse(stat).map(|e| e.process)
    }

    pub fn is_running(self) -> bool {
        read(self.pid).is_some_and(|e| e.process == self && !e.ended)
    }

    /// Ends the session that this process leads and everything it started:
    /// first politely, and after `grace` by force. Returns once all are gone.
    /// Only a process that left both the session and its parents is missed.
    pub fn stop(self, grace: Duration) {
        let began = Instant::now();
        let mut ours = HashSet::from([self]);
        let mut asked = HashSet::new();
        loop {
            let processes = match all() {
                Ok(processes) => processes,
                Err(e) => {
                    eprintln!("can't list processes: {e}");
                    std::thread::sleep(Duration::from_secs(1));
                    continue;
                }
            };
            // Children of children, until no more are found.
            loop {
                let parents: HashSet<i32> = processes
                    .iter()
                    .filter(|e| ours.contains(&e.process))
                    .map(|e| e.process.pid)
                    .collect();
                let before = ours.len();
                ours.extend(
                    processes
                        .iter()
                        .filter(|e| e.session == self.pid || parents.contains(&e.parent))
                        .map(|e| e.process),
                );
                if ours.len() == before {
                    break;
                }
            }
            let left: Vec<Process> = processes
                .iter()
                .filter(|e| !e.ended && ours.contains(&e.process))
                .map(|e| e.process)
                .collect();
            if left.is_empty() {
                return;
            }
            let force = began.elapsed() >= grace;
            for process in left {
                let pid = Pid::from_raw(process.pid);
                if force {
                    let _ = kill(pid, Signal::SIGKILL);
                } else if asked.insert(process) {
                    let _ = kill(pid, Signal::SIGTERM);
                }
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

/// Differs after each start of the machine.
pub fn boot_id() -> std::io::Result<String> {
    std::fs::read_to_string("/proc/sys/kernel/random/boot_id").map(|s| s.trim().to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_with_parentheses_and_spaces_is_read() {
        let stat = "42 (a) S 9 (b) R 7 42 41 0 -1 4 0 0 0 0 0 0 0 0 20 0 1 0 12345 6 7\n";
        let e = parse(stat).unwrap();
        assert_eq!((e.process.pid, e.process.start), (42, 12345));
        assert_eq!((e.parent, e.session, e.ended), (7, 41, false));
        assert!(parse("").is_none());
        let me = Process::find(std::process::id()).unwrap();
        assert!(me.is_running());
        assert!(!Process { start: 1, ..me }.is_running());
    }
}
