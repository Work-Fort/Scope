// SPDX-License-Identifier: Apache-2.0
//! `workfort-sudo-approve`: asks an admin to approve one command as root.

#[cfg(target_os = "linux")]
fn main() {
    let code = sudo_approver::client::run(std::env::args_os().skip(1).collect());
    std::process::exit(code.unwrap_or_else(|e| {
        eprintln!("workfort-sudo-approve: {e}");
        2
    }));
}

#[cfg(not(target_os = "linux"))]
fn main() {
    eprintln!("workfort-sudo-approve runs on Linux only");
    std::process::exit(2);
}
