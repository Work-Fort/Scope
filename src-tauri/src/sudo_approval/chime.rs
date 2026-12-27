// SPDX-License-Identifier: Apache-2.0
//! The sound of a new request. The main window plays it, as for every other
//! notification: it knows the user's sounds, the mute and the quiet hours. The
//! toast waits for it, so that the notification server makes a sound only if
//! WorkFort didn't take care of it.

use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::oneshot;

/// Tauri event: a new request is here. Carries only a number for the answer.
const EVENT: &str = "workfort://sudo-chime";
/// The window answers within 1.5 seconds, unless it is still loading or hangs.
/// A request must show even then.
const TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Default)]
struct Waiting {
    last: u64,
    answer: Option<oneshot::Sender<bool>>,
}

/// The one chime that waits for its answer.
#[derive(Default)]
pub struct Chimes(Mutex<Waiting>);

impl Chimes {
    fn lock(&self) -> MutexGuard<'_, Waiting> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Asks with `ask`, and returns whether the sound was taken care of: played,
    /// or left out because the user wants it quiet.
    pub(super) async fn handled(&self, ask: impl FnOnce(u64) -> bool) -> bool {
        let (sender, answer) = oneshot::channel();
        let id = {
            let mut waiting = self.lock();
            waiting.last += 1;
            waiting.answer = Some(sender);
            waiting.last
        };
        ask(id) && matches!(tokio::time::timeout(TIMEOUT, answer).await, Ok(Ok(true)))
    }

    /// An answer to an earlier chime is too late.
    pub(super) fn answer(&self, id: u64, handled: bool) {
        let mut waiting = self.lock();
        if waiting.last == id {
            if let Some(answer) = waiting.answer.take() {
                let _ = answer.send(handled);
            }
        }
    }
}

/// Has the main window play the sound. `false`: the toast should make one.
pub(super) async fn play(app: &AppHandle) -> bool {
    let Some(chimes) = app.try_state::<Chimes>() else {
        return false;
    };
    let ask = |id| {
        app.get_webview_window("main").is_some()
            && app
                .emit(EVENT, id)
                .inspect_err(|e| log::warn!("failed to emit {EVENT}: {e}"))
                .is_ok()
    };
    chimes.handled(ask).await
}

/// The main window's answer. All it can change is whether a toast makes a sound.
#[tauri::command]
pub fn sudo_approval_chimed(chimes: State<'_, Chimes>, id: u64, handled: bool) {
    chimes.answer(id, handled);
}
