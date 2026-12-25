// SPDX-License-Identifier: Apache-2.0
//! `sudo` requests that an admin approves at the machine (Linux only).
//!
//! `workfort-sudo-approver` is a small root service. An agent account asks it
//! to run one command with the `workfort-sudo-approve` wrapper; WorkFort, on
//! the desktop of a member of the machine's admin group, shows the request and
//! passes the answer back. The service makes every decision and runs the
//! command itself. See `docs/sudo-approver.md`.
//!
//! What the security rests on:
//! - The caller is whoever the kernel says is at the other end of the socket
//!   (`SO_PEERCRED`, user ID only). Nothing a client claims about itself counts.
//! - Group memberships are looked up again for every decision.
//! - A request is stored as used before its command starts, so it never runs
//!   twice.
//! - A job that an admin approved once starts without asking, from files that
//!   only root can change and with inputs that match what the job file allows.
//! - Anything unknown, unreadable or changed means that nothing runs.
#![cfg(target_os = "linux")]

pub mod accounts;
pub mod client;
pub mod command;
pub mod config;
pub mod files;
pub mod job_file;
pub mod jobs;
pub mod process;
pub mod protocol;
pub mod runner;
pub mod server;
pub mod service;
pub mod setup;
pub mod store;
