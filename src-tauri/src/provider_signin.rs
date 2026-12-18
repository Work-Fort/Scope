//! ChatGPT sign-in for an agent account (`window.__WORKFORT_PROVIDER_SIGNIN__`,
//! documented in `docs/frontend/provider-sign-in.md`).
//!
//! The app signs the user in and passes the result on. It keeps nothing:
//! 1. Read the open request from Hive. It names the receiver's public key.
//! 2. Sign in to ChatGPT in the system browser, with a loopback redirect.
//! 3. Check the result, encrypt it for that key, and post it to Hive.
//!
//! Tokens exist only in Rust memory and are wiped when dropped. They never reach
//! the web page, an event, a log line, an error message or the disk. The app
//! trusts Hive to pass on the receiver's real public key.

mod hive;
mod openai;

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use jiff::Timestamp;
use serde::Serialize;
use tauri::State;
use tokio::sync::oneshot;
use zeroize::Zeroizing;

use crate::loopback::{focus_main_window, PrivateListener, WaitingBrowser};
use crate::proxy::AppState;
use hive::{Hive, SignInRequest};
use openai::{OpenAi, Tokens};

const PROVIDER: &str = "openai-chatgpt";

/// How long the user has to finish in the browser.
const BROWSER_LIMIT: Duration = Duration::from_secs(10 * 60);

/// The current time. Tests can move it forward with [`TEST_CLOCK`]; that offset
/// only applies inside the task that sets it, so tests running in parallel
/// don't see each other's clock.
fn now() -> Timestamp {
    #[cfg(test)]
    if let Ok(ahead) = TEST_CLOCK.try_with(|ahead| ahead.load(Ordering::SeqCst)) {
        return Timestamp::now() + jiff::SignedDuration::from_secs(ahead);
    }
    Timestamp::now()
}

#[cfg(test)]
tokio::task_local! {
    /// Seconds by which [`now`] runs ahead of the real clock.
    static TEST_CLOCK: std::sync::Arc<std::sync::atomic::AtomicI64>;
}

const EXPIRED: &str =
    "Hive's request for this sign-in has expired. Wait for a new one, then try again.";

/// What the web page learns about a sign-in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", content = "reason", rename_all = "snake_case")]
pub enum SignInResult {
    /// Hive accepted the encrypted sign-in. The receiver still has to collect it.
    Delivered,
    Cancelled,
    Failed(String),
}

/// The running sign-in. Dropping its sender cancels it.
struct Running {
    slot: Mutex<Option<(u64, oneshot::Sender<()>)>>,
    /// Never restarts: a cancelled sign-in may still be delivering, and its
    /// end must not match a newer one.
    next_id: AtomicU64,
}

static RUNNING: Running = Running::new();

impl Running {
    const fn new() -> Self {
        Self {
            slot: Mutex::new(None),
            next_id: AtomicU64::new(0),
        }
    }

    fn slot(&self) -> std::sync::MutexGuard<'_, Option<(u64, oneshot::Sender<()>)>> {
        self.slot.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Registers a new sign-in and cancels the previous one.
    fn begin(&self) -> (u64, oneshot::Receiver<()>) {
        let (tx, rx) = oneshot::channel();
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        *self.slot() = Some((id, tx));
        (id, rx)
    }

    fn end(&self, id: u64) {
        let mut slot = self.slot();
        if slot.as_ref().is_some_and(|(current, _)| *current == id) {
            *slot = None;
        }
    }

    fn cancel(&self) {
        self.slot().take();
    }
}

/// Tauri command: signs an account in and delivers the result.
#[tauri::command]
pub async fn start_provider_sign_in(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    fort: String,
    provider: String,
    account: String,
) -> Result<SignInResult, String> {
    if provider != PROVIDER {
        return Ok(SignInResult::Failed(
            "This version of the WorkFort app doesn't support that provider.".into(),
        ));
    }
    let openai = match OpenAi::official() {
        Ok(openai) => openai,
        Err(reason) => return Ok(SignInResult::Failed(reason)),
    };
    let hive = match Hive::new(state.inner(), &fort, &account) {
        Ok(hive) => hive,
        Err(reason) => return Ok(SignInResult::Failed(reason)),
    };
    let open_browser = |url: &str| {
        use tauri_plugin_opener::OpenerExt;
        // The opener's error may quote the address, so it isn't passed on.
        app.opener().open_url(url, None::<&str>).map_err(|_| ())
    };
    let (id, cancelled) = RUNNING.begin();
    let (result, came_back) = sign_in(&hive, &openai, open_browser, BROWSER_LIMIT, cancelled).await;
    RUNNING.end(id);
    if came_back {
        focus_main_window(&app);
    }
    Ok(result)
}

/// Tauri command: cancels the running provider sign-in, if any.
#[tauri::command]
pub fn cancel_provider_sign_in() {
    RUNNING.cancel();
}

/// Runs one sign-in. Also returns whether the browser came back to the app.
async fn sign_in(
    hive: &Hive<'_>,
    openai: &OpenAi,
    open_browser: impl FnOnce(&str) -> Result<(), ()>,
    browser_limit: Duration,
    cancelled: oneshot::Receiver<()>,
) -> (SignInResult, bool) {
    let mut browser = None;
    let sealed = tokio::select! {
        biased;
        _ = cancelled => None,
        sealed = obtain(hive, openai, open_browser, browser_limit, &mut browser) => Some(sealed),
    };
    // Not cancellable from here on: Hive may already have the delivery.
    let result = match sealed {
        None => SignInResult::Cancelled,
        Some(Err(reason)) => SignInResult::Failed(reason),
        Some(Ok((request_id, sealed))) => match hive.deliver(&request_id, &sealed).await {
            Ok(()) => SignInResult::Delivered,
            Err(reason) => SignInResult::Failed(reason),
        },
    };
    let came_back = browser.is_some();
    if let Some(browser) = browser {
        let (title, message) = browser_page(&result);
        browser.reply(title, &message).await;
    }
    (result, came_back)
}

/// Title and text of the page the browser shows at the end.
fn browser_page(result: &SignInResult) -> (&'static str, String) {
    const BACK: &str = "You can close this tab and go back to WorkFort.";
    match result {
        SignInResult::Delivered => ("You're signed in to ChatGPT", BACK.into()),
        SignInResult::Cancelled => ("Sign-in cancelled", BACK.into()),
        SignInResult::Failed(reason) => ("ChatGPT sign-in didn't work", format!("{reason} {BACK}")),
    }
}

/// Signs in and returns the request ID with the encrypted result. `browser` is
/// set as soon as the browser is back and waiting for its page.
async fn obtain(
    hive: &Hive<'_>,
    openai: &OpenAi,
    open_browser: impl FnOnce(&str) -> Result<(), ()>,
    browser_limit: Duration,
    browser: &mut Option<WaitingBrowser>,
) -> Result<(String, String), String> {
    let request = hive.open_request().await?;
    let left = Duration::try_from(now().duration_until(request.expires_at)).map_err(|_| EXPIRED)?;

    let listener = PrivateListener::bind().await.map_err(|e| {
        log::warn!("provider sign-in: cannot listen on 127.0.0.1: {e}");
        "The app couldn't prepare for the answer from the browser. Try again."
    })?;
    let redirect_uri = listener.redirect_uri();
    let pkce = scope_core::infra::oidc::generate_pkce();
    let url = openai.authorize_url(&request, &redirect_uri, &pkce);
    open_browser(url.as_str()).map_err(|()| "The app couldn't open your browser.")?;

    let callback = tokio::time::timeout(left.min(browser_limit), listener.wait(&pkce.state)).await;
    let Ok((callback, waiting)) = callback else {
        return Err("The sign-in wasn't finished in the browser in time. Try again.".into());
    };
    *browser = Some(waiting);

    let (code, client_id) = openai.read_callback(&callback, request.known.as_ref())?;
    request.check_not_expired()?;
    let tokens = openai
        .exchange(&code, &client_id, &redirect_uri, &pkce.verifier)
        .await?;
    let subject = openai
        .check_id_token(&tokens.id_token, &client_id, &pkce.nonce)
        .await?;
    if request.known.as_ref().is_some_and(|k| k.subject != subject) {
        return Err(
            "This is a different ChatGPT account. To use it, add a new account in Hive.".into(),
        );
    }
    tokens.check_complete()?;
    request.check_not_expired()?;
    let sealed = seal(&request, &client_id, &tokens)?;
    Ok((request.request_id, sealed))
}

/// What the receiver finds in the encrypted file (version 1).
#[derive(Serialize)]
struct Content<'a> {
    version: u32,
    request_id: &'a str,
    account_id: &'a str,
    host_id: &'a str,
    client_id: &'a str,
    access_token: &'a str,
    refresh_token: &'a str,
    id_token: &'a str,
    scope: &'a str,
    expires_at: Timestamp,
    #[serde(skip_serializing_if = "Option::is_none")]
    earliest_refresh_at: Option<Timestamp>,
}

/// Encrypts the tokens for the request's key: a binary `age` file, as base64.
fn seal(request: &SignInRequest, client_id: &str, tokens: &Tokens) -> Result<String, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use std::io::Write;

    let content = Content {
        version: 1,
        request_id: &request.request_id,
        account_id: &request.account_id,
        host_id: &request.host_id,
        client_id,
        access_token: &tokens.access_token,
        refresh_token: &tokens.refresh_token,
        id_token: &tokens.id_token,
        scope: &tokens.scope,
        expires_at: tokens.expires_at()?,
        earliest_refresh_at: tokens.earliest_refresh_at(),
    };
    let encrypt = || -> std::io::Result<Vec<u8>> {
        // Sized so that the plain text is never copied to a larger buffer.
        let mut plain = Zeroizing::new(Vec::with_capacity(2 * openai::MAX_RESPONSE));
        serde_json::to_writer(&mut *plain, &content)?;
        let recipient: &dyn age::Recipient = &request.public_key;
        let encryptor = age::Encryptor::with_recipients(std::iter::once(recipient))
            .map_err(std::io::Error::other)?;
        let mut sealed = Vec::new();
        let mut writer = encryptor.wrap_output(&mut sealed)?;
        writer.write_all(&plain)?;
        writer.finish()?;
        Ok(sealed)
    };
    encrypt().map(|s| STANDARD.encode(s)).map_err(|e| {
        log::warn!("provider sign-in: encryption failed: {e}");
        "The app couldn't encrypt the sign-in, so it wasn't sent.".into()
    })
}

#[cfg(test)]
mod tests;
