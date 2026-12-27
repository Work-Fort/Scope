// SPDX-License-Identifier: Apache-2.0
//! How requests read on a notification. What an agent wrote goes in with its
//! hidden characters made visible (the window does the same in
//! `web/shell/src/sudo/reveal.ts`), and [`super::toasts`] escapes markup.

use sudo_approver::command::{hidden, one_line};
use sudo_approver::protocol::SudoApprovalRequestFrame;

use super::remote::Remote;
use super::toasts::{Key, Toast};
use crate::desktop_notify::DEFAULT_ACTION;

pub const APPROVE: &str = "approve";
pub const DENY: &str = "deny";
const REVIEW: &str = "review";

/// Characters of a command on a notification that doesn't offer Approve. One
/// that does shows all of it.
const PREVIEW: usize = 100;
/// What the smallest of the common notifications shows, mako's with its default
/// settings, title included. It cuts off the rest without a sign.
const LINES: usize = 4;
const COLUMNS: usize = 34;

/// Makes characters visible that don't show, or that change how others show.
pub fn reveal(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if hidden(c) {
            out.push_str(&format!("\u{27e8}U+{:04X}\u{27e9}", u32::from(c)));
        } else {
            out.push(c);
        }
    }
    out
}

fn preview(text: &str) -> String {
    match text.char_indices().nth(PREVIEW) {
        Some((at, _)) => format!("{}…", reveal(&text[..at])),
        None => reveal(text),
    }
}

/// The lines a text takes at most, broken at spaces and within long words.
fn lines(text: &str) -> usize {
    text.lines()
        .map(|line| {
            let (mut lines, mut used) = (1, 0);
            for word in line.split(' ') {
                let length = word.chars().count();
                if used > 0 && used + 1 + length <= COLUMNS {
                    used += 1 + length;
                    continue;
                }
                lines += usize::from(used > 0) + length.saturating_sub(1) / COLUMNS;
                used = length.saturating_sub(1) % COLUMNS + 1;
            }
            lines
        })
        .sum()
}

fn title(r: &SudoApprovalRequestFrame, machine: Option<&str>) -> String {
    let requester = preview(&r.requester);
    match machine {
        None => format!("Run as root for {requester}?"),
        Some(id) => format!(
            "Run as root on {} for {requester}?",
            machine_name(&r.host, id)
        ),
    }
}

/// Another machine, by its name for people and, if that differs, its ID.
fn machine_name(host: &str, id: &str) -> String {
    if host == id {
        preview(id)
    } else {
        format!("{} ({})", preview(host), preview(id))
    }
}

/// Everything there is to know about a request without a script or warnings.
fn in_full(r: &SudoApprovalRequestFrame) -> String {
    let mut text = format!("{}\nin {}", reveal(&one_line(&r.argv)), reveal(&r.cwd));
    if r.argv.first() != Some(&r.executable) {
        text.push_str(&format!("\nruns {}", reveal(&r.executable)));
    }
    text
}

/// Whether a notification may offer Approve: the service allows it, and all of
/// the request can be seen there. `machine` is the ID of another machine.
pub fn can_approve(r: &SudoApprovalRequestFrame, machine: Option<&str>) -> bool {
    r.inline_approve
        && r.script.is_none()
        && r.details.is_none()
        && r.warnings.is_empty()
        && lines(&title(r, machine)) + lines(&in_full(r)) <= LINES
}

/// The command comes first: a server that cuts off a long text cuts the end.
pub fn request(r: &SudoApprovalRequestFrame) -> Toast {
    toast(r, None)
}

/// The same for a request of another machine.
pub fn remote(r: &Remote) -> Toast {
    let mut toast = toast(&r.frame(), Some(&r.request.machine_id));
    if r.refusal.is_some() {
        toast.body.push_str("\nAn earlier answer didn't count.");
    }
    toast
}

fn toast(r: &SudoApprovalRequestFrame, machine: Option<&str>) -> Toast {
    let command = one_line(&r.argv);
    // A click on the notification itself. Never Approve: some servers (mako)
    // have no buttons, and only a click.
    let mut actions = vec![(DEFAULT_ACTION, "Review")];
    let body = if can_approve(r, machine) {
        actions.push((APPROVE, "Approve"));
        in_full(r)
    } else {
        actions.push((REVIEW, "Review"));
        let what = match (r.warnings.len(), r.script.is_some()) {
            (0, true) => "It runs a script.".to_owned(),
            (0, false) => "Open Review to see all of it.".to_owned(),
            (1, _) => "There is a warning.".to_owned(),
            (n, _) => format!("There are {n} warnings."),
        };
        format!("{}\n{what}", preview(&command))
    };
    actions.push((DENY, "Deny"));
    Toast {
        key: Key::Request(r.id.clone()),
        title: title(r, machine),
        body,
        actions,
        critical: true,
        silent: false,
    }
}

pub fn summary(count: usize) -> Toast {
    let (title, body) = match count {
        1 => (
            "1 sudo request is waiting".to_owned(),
            "An agent wants to run a command as root.",
        ),
        n => (
            format!("{n} sudo requests are waiting"),
            "Agents want to run commands as root.",
        ),
    };
    Toast {
        key: Key::Summary,
        title,
        body: body.into(),
        actions: vec![(DEFAULT_ACTION, "Show"), (REVIEW, "Show Requests")],
        critical: true,
        silent: false,
    }
}

pub fn message(number: u64, title: String, body: String) -> Toast {
    Toast {
        key: Key::Message(number),
        title,
        body: reveal(&body),
        actions: vec![(DEFAULT_ACTION, "Show")],
        critical: false,
        silent: false,
    }
}
