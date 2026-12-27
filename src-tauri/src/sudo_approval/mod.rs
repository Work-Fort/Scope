// SPDX-License-Identifier: Apache-2.0
//! Approving agents' `sudo` commands at the machine (Linux): the desktop side of
//! the root service in `crates/sudo-approver`. See `docs/sudo-approver.md`.
//!
//! - [`client`] keeps the connection to the service's Unix socket. It works
//!   offline, and in the background (`--background`) too.
//! - [`state`] knows the open requests and what follows from each message.
//! - [`toasts`] puts them on the desktop, [`text`] says how they read.
//! - [`chime`] has the main window play the sound of a new one.
//! - [`window`] is the list of open requests and the Review window.
//! - [`remote`] brings the requests of other machines from Flow, and answers
//!   them with a signature by the root service of this one.
//! - [`jobs`] shows the fixed jobs of other machines and switches them off.
//! - [`wake`] tells Flow to wake the agent once its command has ended.
//!
//! The service decides everything; who may approve is up to it. Here the rules
//! are about not approving by accident or by trickery:
//! - Only the Review window and a notification's own Approve button can approve.
//!   The main window can't: it runs the web interfaces of the fort's services.
//! - A notification offers Approve only when the service allows it. A click on
//!   its body opens Review.
//! - Nothing that opens by itself takes the keyboard focus.
//! - Of another machine's request, only what is in the bytes that get signed is
//!   shown, never the title or description of its item in Flow.

pub mod chime;
mod client;
mod jobs;
mod remote;
mod state;
#[cfg(test)]
mod tests;
mod text;
mod toasts;
mod wake;
pub mod window;

use std::sync::Arc;

use tauri::{AppHandle, Emitter, Manager, Runtime};
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver};

use crate::proxy::AppState;
use client::Hub;
pub use state::Summary;
use state::{Effect, View};
use toasts::{Command, Key, What};

/// Tauri event: the open requests changed. Carries a [`state::Summary`], never
/// what is in a request.
pub const CHANGED_EVENT: &str = "workfort://sudo-approvals";

/// What the Tauri commands and the tray use.
pub struct SudoApprovals(Arc<Hub>);

/// Connects to the root service, now or once there is one, and shows requests.
pub fn start(app: &AppHandle) {
    let (hub, effects) = Hub::new();
    app.manage(SudoApprovals(hub.clone()));
    app.manage(chime::Chimes::default());
    let (toasts, commands) = unbounded_channel();
    let (reports, events) = unbounded_channel();
    tauri::async_runtime::spawn(toasts::run(commands, reports));
    tauri::async_runtime::spawn(on_toast_events(hub.clone(), events));
    tauri::async_runtime::spawn(apply(app.clone(), hub.clone(), effects, toasts));
    if let Some(state) = app.try_state::<AppState>() {
        let state = state.inner().clone();
        tauri::async_runtime::spawn(remote::follow(hub.clone(), state.clone()));
        tauri::async_runtime::spawn(remote::listen(hub.clone(), state));
    }
    tauri::async_runtime::spawn(client::run(hub));
}

/// Whether an item in Flow is a request that is shown here, so that Flow's own
/// notification about it doesn't pop up as well.
pub async fn shows<R: Runtime>(app: &AppHandle<R>, state: &AppState, item: &str) -> bool {
    match app.try_state::<SudoApprovals>() {
        Some(approvals) => {
            let hub = approvals.0.clone();
            remote::shows(&hub, state, item).await
        }
        None => false,
    }
}

/// The user acted on a toast, or it couldn't offer buttons.
async fn on_toast_events(hub: Arc<Hub>, mut events: UnboundedReceiver<toasts::Event>) {
    while let Some(event) = events.recv().await {
        on_toast_event(&hub, event);
    }
}

fn on_toast_event(hub: &Hub, event: toasts::Event) {
    let view = match &event.key {
        Key::Request(id) => View::Review {
            id: id.clone(),
            from_list: false,
        },
        Key::Summary | Key::Message(_) => View::List,
    };
    match (&event.key, event.what) {
        (Key::Request(id), What::Action(action)) if action == text::APPROVE => {
            hub.answer(id, true, true)
        }
        (Key::Request(id), What::Action(action)) if action == text::DENY => {
            hub.answer(id, false, true)
        }
        (_, What::Action(_)) => hub.open(view, true),
        // Without buttons a message is only to be read.
        (Key::Message(_), What::NoActions) => {}
        (_, What::NoActions) => hub.open(view, false),
    }
}

/// Carries out what follows from each change, in order.
async fn apply(
    app: AppHandle,
    hub: Arc<Hub>,
    mut effects: UnboundedReceiver<Effect>,
    toasts: tokio::sync::mpsc::UnboundedSender<Command>,
) {
    let show = |toast| drop(toasts.send(Command::Show(toast)));
    // Only something new makes a sound, not a toast that is shown again.
    let show_request = |toast, silent: &mut bool| {
        let silent = std::mem::replace(silent, true);
        show(toasts::Toast { silent, ..toast });
    };
    let mut silent = true;
    let mut messages = 0;
    while let Some(effect) = effects.recv().await {
        match effect {
            Effect::Chime => silent = chime::play(&app).await,
            Effect::ShowRequest(request) => show_request(text::request(&request), &mut silent),
            Effect::ShowRemote(remote) => show_request(text::remote(&remote), &mut silent),
            Effect::AnswerRemote { remote, approve } => {
                let Some(state) = app.try_state::<AppState>() else {
                    continue;
                };
                let (state, hub) = (state.inner().clone(), hub.clone());
                tauri::async_runtime::spawn(async move {
                    remote::answer(&hub, &state, &remote, approve).await;
                });
            }
            Effect::ShowSummary(count) => show_request(text::summary(count), &mut silent),
            Effect::CloseRequest(id) => drop(toasts.send(Command::Close(Key::Request(id)))),
            Effect::CloseSummary => drop(toasts.send(Command::Close(Key::Summary))),
            Effect::Tell { title, body } => {
                messages += 1;
                show(text::message(messages, title, body));
            }
            Effect::OpenWindow { focus } => window::open(&app, focus),
            Effect::CloseWindow => window::close(&app),
            Effect::Changed(summary) => {
                crate::tray::set_sudo_entry(&app, summary);
                if let Err(e) = app.emit(CHANGED_EVENT, summary) {
                    log::warn!("failed to emit {CHANGED_EVENT}: {e}");
                }
            }
            Effect::Finished(frame) => {
                let Some(state) = app.try_state::<AppState>() else {
                    continue;
                };
                let (state, hub) = (state.inner().clone(), hub.clone());
                tauri::async_runtime::spawn(async move {
                    wake::pass_on(&hub, &state, &frame).await;
                });
            }
        }
    }
}
