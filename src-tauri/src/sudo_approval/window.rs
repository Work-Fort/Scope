// SPDX-License-Identifier: Apache-2.0
//! The approval window: the open requests, and Review of one of them. It is a
//! window of its own (`web/shell/sudo-approval.html`), apart from the main one
//! and whatever the user does there.

use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use super::jobs::{self, JobOff};
use super::state::{Detail, Snapshot, Summary, View};
use super::SudoApprovals;
use crate::proxy::AppState;

pub const WINDOW: &str = "sudo-approval";

/// Opens the window or, with `focus`, brings it to the front.
pub(super) fn open(app: &AppHandle, focus: bool) {
    if let Some(window) = app.get_webview_window(WINDOW) {
        if focus {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
        return;
    }
    let url = WebviewUrl::App("sudo-approval.html".into());
    let builder = WebviewWindowBuilder::new(app, WINDOW, url)
        .title("Sudo Requests - WorkFort")
        .inner_size(680.0, 620.0)
        .min_inner_size(360.0, 360.0)
        // Someone may be typing elsewhere.
        .focused(focus);
    let builder = crate::webkit_extension::install(builder, app);
    if let Err(e) = crate::external_links::install(builder, app).build() {
        log::error!("sudo approvals: can't open the window: {e}");
        on_destroyed(app);
    }
}

pub(super) fn close(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(WINDOW) {
        let _ = window.destroy();
    }
}

pub fn on_destroyed(app: &AppHandle) {
    if let Some(state) = app.try_state::<SudoApprovals>() {
        state.0.window_closed();
    }
}

/// Opens the list, from the tray or the main window.
pub fn open_list(app: &AppHandle) {
    open_view(app, View::List);
}

fn open_view(app: &AppHandle, view: View) {
    if let Some(state) = app.try_state::<SudoApprovals>() {
        state.0.open(view, true);
    }
}

/// Only the approval window sees requests and answers them. The main window
/// also runs the web interfaces of the fort's services.
fn only_here(window: &WebviewWindow) -> Result<(), String> {
    allowed(window.label())
}

pub(super) fn allowed(label: &str) -> Result<(), String> {
    if label == WINDOW {
        return Ok(());
    }
    log::warn!("sudo approvals: refused a call from the window {label:?}");
    Err("only the approval window can do this".into())
}

#[tauri::command]
pub fn sudo_approval_summary(state: State<'_, SudoApprovals>) -> Summary {
    state.0.summary()
}

#[tauri::command]
pub fn sudo_approval_open(app: AppHandle) {
    open_list(&app);
}

/// Whether this computer has a key to sign with.
#[tauri::command]
pub fn sudo_approval_can_sign(state: State<'_, SudoApprovals>) -> bool {
    state.0.can_sign()
}

/// Shows this computer's key, in the approval window: in the main one, an
/// interface of the fort could put another key in its place.
#[tauri::command]
pub fn sudo_approval_open_device(app: AppHandle) {
    open_view(&app, View::Device);
}

/// Shows the fixed jobs of other machines, in the approval window.
#[tauri::command]
pub fn sudo_approval_open_jobs(app: AppHandle) {
    open_view(&app, View::Jobs);
}

#[tauri::command]
pub fn sudo_approval_show_jobs(
    window: WebviewWindow,
    state: State<'_, SudoApprovals>,
) -> Result<(), String> {
    only_here(&window)?;
    state.0.show_jobs();
    Ok(())
}

/// Reads the fixed jobs again. What was found is in the state.
#[tauri::command]
pub async fn sudo_approval_load_jobs(
    window: WebviewWindow,
    state: State<'_, SudoApprovals>,
    app_state: State<'_, AppState>,
) -> Result<(), String> {
    only_here(&window)?;
    jobs::load(&state.0, &app_state).await;
    Ok(())
}

/// Signs that a job is switched off, and passes that on.
#[tauri::command]
pub async fn sudo_approval_job_off(
    window: WebviewWindow,
    state: State<'_, SudoApprovals>,
    app_state: State<'_, AppState>,
    job: JobOff,
) -> Result<(), String> {
    only_here(&window)?;
    jobs::switch_off(&state.0, &app_state, &job).await;
    Ok(())
}

#[tauri::command]
pub fn sudo_approval_show_device(
    window: WebviewWindow,
    state: State<'_, SudoApprovals>,
) -> Result<(), String> {
    only_here(&window)?;
    state.0.show_device();
    Ok(())
}

#[tauri::command]
pub fn sudo_approval_state(
    window: WebviewWindow,
    state: State<'_, SudoApprovals>,
) -> Result<Snapshot, String> {
    only_here(&window)?;
    Ok(state.0.snapshot())
}

/// `None` once the request isn't open any more. Async: a script can be large.
#[tauri::command]
pub async fn sudo_approval_request(
    window: WebviewWindow,
    state: State<'_, SudoApprovals>,
    id: String,
) -> Result<Option<Detail>, String> {
    only_here(&window)?;
    Ok(state.0.detail(&id))
}

/// Shows a request, or without an ID the list.
#[tauri::command]
pub fn sudo_approval_show(
    window: WebviewWindow,
    state: State<'_, SudoApprovals>,
    id: Option<String>,
) -> Result<(), String> {
    only_here(&window)?;
    state.0.show(id);
    Ok(())
}

#[tauri::command]
pub fn sudo_approval_answer(
    window: WebviewWindow,
    state: State<'_, SudoApprovals>,
    id: String,
    approve: bool,
) -> Result<(), String> {
    only_here(&window)?;
    state.0.try_answer(&id, approve, false)
}

#[tauri::command]
pub fn sudo_approval_dismiss_notice(
    window: WebviewWindow,
    state: State<'_, SudoApprovals>,
    id: String,
) -> Result<(), String> {
    only_here(&window)?;
    state.0.dismiss_notice(&id);
    Ok(())
}

/// Closes the window; its request stays open.
#[tauri::command]
pub fn sudo_approval_close(window: WebviewWindow) -> Result<(), String> {
    only_here(&window)?;
    window.destroy().map_err(|e| e.to_string())
}
