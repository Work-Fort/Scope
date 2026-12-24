//! One-shot loopback HTTP listener for desktop OIDC redirects
//! (`http://127.0.0.1:<port>/auth/callback`, RFC 8252 §7.3).
//!
//! Started when a desktop login begins with a loopback redirect URI. It waits
//! for the browser redirect carrying the expected `state`, serves a short
//! confirmation page, emits the full callback URL to the frontend, focuses the
//! main window, and shuts down. It also stops on timeout, on cancel, or when a
//! newer login replaces it.
//!
//! [`PrivateListener`] is a second, independent listener for provider sign-ins
//! (`provider_signin.rs`). It picks its own free port, hands the callback to its
//! Rust caller instead of the frontend, and neither it nor the WorkFort listener
//! can stop the other.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use url::Url;

/// Tauri event carrying the full callback URL to the frontend.
pub const CALLBACK_EVENT: &str = "workfort://oidc-callback";

/// How long the listener waits for the browser redirect.
pub const LISTEN_TIMEOUT: Duration = Duration::from_secs(5 * 60);

const MAX_REQUEST_HEAD: usize = 8 * 1024;

/// Per-connection read timeout. Browsers open speculative "preconnect"
/// sockets that never send a request; each connection is served on its own
/// task, and this bounds how long an idle one is kept open.
const READ_TIMEOUT: Duration = Duration::from_secs(2);

/// Handle of the currently running listener, so a new login (or a cancel)
/// frees the port before the next bind.
static ACTIVE: Mutex<Option<tauri::async_runtime::JoinHandle<()>>> = Mutex::new(None);

/// Number of the newest [`Attempt`]; cancelling moves it on too.
static LATEST_ATTEMPT: AtomicU64 = AtomicU64::new(0);

/// Held while a new listener takes the port over from the previous one.
static STARTING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// How long to wait for a stopped listener to let go of the port.
const STOP_TIMEOUT: Duration = Duration::from_secs(2);

/// Loopback redirect target parsed from a redirect URI.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoopbackTarget {
    pub port: u16,
    pub path: String,
}

/// Returns the loopback target when `redirect_uri` is `http://127.0.0.1:<port>/...`
/// with an explicit port. The listener only binds `127.0.0.1`, so `localhost`
/// and `[::1]` redirects are rejected rather than silently missed (RFC 8252
/// §8.3 recommends the IP literal). Other URIs (for example
/// `workfort://auth/callback` on Android) return `None`.
pub fn parse_loopback_redirect(redirect_uri: &str) -> Option<LoopbackTarget> {
    let url = Url::parse(redirect_uri.trim()).ok()?;
    if url.scheme() != "http" {
        return None;
    }
    if url.host_str()? != "127.0.0.1" {
        return None;
    }
    let port = url.port()?;
    let path = if url.path().is_empty() {
        "/".to_string()
    } else {
        url.path().to_string()
    };
    Some(LoopbackTarget { port, path })
}

/// What the listener should do with one incoming request.
#[derive(Debug, PartialEq, Eq)]
enum Outcome {
    /// Matching callback (code or error with our state): reply and finish.
    Complete { callback_url: String },
    /// Right path but wrong / missing state: reply 400 and keep listening.
    BadState,
    /// Anything else (favicon, probes): reply 404 and keep listening.
    NotFound,
}

fn classify_request(head: &str, target: &LoopbackTarget, expected_state: &str) -> Outcome {
    let Some(request_line) = head.lines().next() else {
        return Outcome::NotFound;
    };
    let mut parts = request_line.split_whitespace();
    let (Some(method), Some(raw_target)) = (parts.next(), parts.next()) else {
        return Outcome::NotFound;
    };
    if method != "GET" {
        return Outcome::NotFound;
    }
    let base = format!("http://127.0.0.1:{}", target.port);
    let Ok(url) = Url::parse(&format!("{base}{raw_target}")) else {
        return Outcome::NotFound;
    };
    if url.path() != target.path {
        return Outcome::NotFound;
    }
    let state = url
        .query_pairs()
        .find(|(k, _)| k == "state")
        .map(|(_, v)| v.into_owned());
    if state.as_deref() != Some(expected_state) {
        return Outcome::BadState;
    }
    Outcome::Complete {
        callback_url: url.to_string(),
    }
}

fn html_response(status: &str, title: &str, message: &str) -> Vec<u8> {
    let body = format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">\
<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\
<title>{title}</title><style>\
body{{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;\
font-family:system-ui,-apple-system,sans-serif;background:#0f1115;color:#e6e8eb}}\
main{{max-width:28rem;padding:2rem;text-align:center}}\
h1{{font-size:1.25rem;margin:0 0 .75rem}}p{{margin:0;color:#a3a9b3;line-height:1.5}}\
</style></head><body><main><h1>{title}</h1><p>{message}</p></main></body></html>"
    );
    format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\n\
Cache-Control: no-store\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
    .into_bytes()
}

async fn read_request_head(stream: &mut TcpStream) -> Option<String> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    loop {
        let n = tokio::time::timeout(READ_TIMEOUT, stream.read(&mut chunk))
            .await
            .ok()?
            .ok()?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.windows(4).any(|w| w == b"\r\n\r\n") || buf.len() >= MAX_REQUEST_HEAD {
            break;
        }
    }
    Some(String::from_utf8_lossy(&buf).into_owned())
}

/// A matching callback whose browser tab is still waiting for its page.
struct Callback {
    url: String,
    stream: TcpStream,
}

async fn write_page(mut stream: TcpStream, response: &[u8]) {
    let _ = stream.write_all(response).await;
    let _ = stream.shutdown().await;
}

/// Reads one request. Returns it unanswered if it is the matching callback;
/// answers anything else.
async fn handle_connection(
    mut stream: TcpStream,
    target: &LoopbackTarget,
    expected_state: &str,
) -> Option<Callback> {
    let head = read_request_head(&mut stream).await?;
    let response = match classify_request(&head, target, expected_state) {
        Outcome::Complete { callback_url } => {
            return Some(Callback {
                url: callback_url,
                stream,
            })
        }
        Outcome::BadState => html_response(
            "400 Bad Request",
            "Sign-in link expired",
            "This sign-in response does not match the current request. Start sign-in again from WorkFort.",
        ),
        Outcome::NotFound => html_response("404 Not Found", "Not found", ""),
    };
    write_page(stream, &response).await;
    None
}

/// Serves requests until a matching callback arrives, confirms it to the
/// browser, and returns its URL.
async fn serve_until_callback<L: Accept>(
    listener: L,
    target: LoopbackTarget,
    expected_state: String,
) -> Option<String> {
    let callback = accept_callback(&listener, target, expected_state).await;
    let page = html_response(
        "200 OK",
        "Sign-in complete",
        "You can close this tab and return to WorkFort.",
    );
    write_page(callback.stream, &page).await;
    Some(callback.url)
}

/// Serves requests until a matching callback arrives.
///
/// Each connection runs on its own task, so an idle preconnect socket can
/// never block the real redirect. All connection tasks are aborted when this
/// returns (the `JoinSet` is dropped).
async fn accept_callback<L: Accept>(
    listener: &L,
    target: LoopbackTarget,
    expected_state: String,
) -> Callback {
    let target = std::sync::Arc::new(target);
    let expected_state = std::sync::Arc::<str>::from(expected_state);
    let mut conns = tokio::task::JoinSet::new();
    loop {
        tokio::select! {
            accepted = listener.accept_stream() => {
                let stream = match accepted {
                    Ok(stream) => stream,
                    Err(e) => {
                        // Transient (EMFILE, ECONNABORTED, ...): keep the
                        // listener alive; back off briefly so a persistent
                        // error cannot spin the loop.
                        log::warn!("OIDC loopback accept failed: {e}");
                        tokio::time::sleep(ACCEPT_ERROR_BACKOFF).await;
                        continue;
                    }
                };
                let target = target.clone();
                let expected_state = expected_state.clone();
                conns.spawn(async move {
                    handle_connection(stream, &target, &expected_state).await
                });
            }
            Some(done) = conns.join_next(), if !conns.is_empty() => {
                if let Ok(Some(callback)) = done {
                    return callback;
                }
            }
        }
    }
}

/// Back-off after a failed `accept()` before trying again.
const ACCEPT_ERROR_BACKOFF: Duration = Duration::from_millis(50);

/// Source of accepted connections (a `TcpListener`; faked in tests).
trait Accept {
    async fn accept_stream(&self) -> std::io::Result<TcpStream>;
}

impl Accept for TcpListener {
    async fn accept_stream(&self) -> std::io::Result<TcpStream> {
        self.accept().await.map(|(stream, _)| stream)
    }
}

async fn bind_loopback(port: u16) -> std::io::Result<TcpListener> {
    // Another program (or a second WorkFort) may be about to release the
    // port; retry briefly.
    let mut last_err = None;
    for _ in 0..10 {
        match TcpListener::bind(("127.0.0.1", port)).await {
            Ok(l) => return Ok(l),
            Err(e) => {
                last_err = Some(e);
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::other("bind failed")))
}

/// Port of the WorkFort sign-in redirect. [`PrivateListener`] never takes it.
#[cfg(desktop)]
const WORKFORT_PORT: u16 = 16199;

#[cfg(desktop)]
const CALLBACK_PATH: &str = "/auth/callback";

/// A one-shot listener on its own free port. It belongs to its owner: dropping
/// it closes the port.
#[cfg(desktop)]
pub struct PrivateListener {
    listener: TcpListener,
    port: u16,
}

#[cfg(desktop)]
impl PrivateListener {
    pub async fn bind() -> std::io::Result<Self> {
        let mut listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        if listener.local_addr()?.port() == WORKFORT_PORT {
            // Bind again before the first one is dropped, to get another port.
            listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        }
        let port = listener.local_addr()?.port();
        Ok(Self { listener, port })
    }

    pub fn redirect_uri(&self) -> String {
        format!("http://127.0.0.1:{}{CALLBACK_PATH}", self.port)
    }

    /// Waits for the redirect carrying `expected_state`, then closes the port.
    /// The browser keeps waiting until [`WaitingBrowser::reply`] is called.
    pub async fn wait(self, expected_state: &str) -> (Url, WaitingBrowser) {
        let target = LoopbackTarget {
            port: self.port,
            path: CALLBACK_PATH.into(),
        };
        loop {
            let callback =
                accept_callback(&self.listener, target.clone(), expected_state.into()).await;
            if let Ok(url) = Url::parse(&callback.url) {
                return (url, WaitingBrowser(callback.stream));
            }
        }
    }
}

/// The browser tab that delivered a callback and is waiting for its page.
#[cfg(desktop)]
pub struct WaitingBrowser(TcpStream);

#[cfg(desktop)]
impl WaitingBrowser {
    /// Shows a page with plain text.
    pub async fn reply(self, title: &str, message: &str) {
        let page = html_response("200 OK", &escape_html(title), &escape_html(message));
        write_page(self.0, &page).await;
    }
}

#[cfg(desktop)]
fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// Brings the app back to the front after the browser is done.
pub fn focus_main_window<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    #[cfg(desktop)]
    {
        use tauri::Manager;
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
    #[cfg(not(desktop))]
    let _ = app;
}

/// One try at a WorkFort sign-in. Starting another one, or cancelling, ends it:
/// an older try that is still looking up its fort must not take the port (or
/// the pending login) from the one the user is waiting for.
#[derive(Debug)]
pub struct Attempt(u64);

impl Attempt {
    /// Starts a new try, which supersedes every earlier one. A listener that is
    /// already waiting keeps the port until [`start`] replaces it.
    pub fn begin() -> Self {
        Self(LATEST_ATTEMPT.fetch_add(1, Ordering::SeqCst) + 1)
    }

    pub fn ensure_current(&self) -> Result<(), String> {
        if LATEST_ATTEMPT.load(Ordering::SeqCst) == self.0 {
            Ok(())
        } else {
            Err("This sign-in was cancelled or replaced by a newer one".into())
        }
    }
}

fn active() -> std::sync::MutexGuard<'static, Option<tauri::async_runtime::JoinHandle<()>>> {
    ACTIVE.lock().unwrap_or_else(|e| e.into_inner())
}

/// Stops the running WorkFort sign-in listener, if any, and ends a sign-in that
/// has not started its listener yet.
pub fn cancel() {
    // Under the lock, so that `start` either sees it or has stored its handle.
    let mut active = active();
    LATEST_ATTEMPT.fetch_add(1, Ordering::SeqCst);
    if let Some(handle) = active.take() {
        handle.abort();
    }
}

/// Starts the one-shot listener for `redirect_uri` if it is a loopback URI.
/// Binds before returning, so the browser can never race the listener.
pub async fn start<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    redirect_uri: &str,
    expected_state: String,
    attempt: &Attempt,
) -> Result<(), String> {
    let Some(target) = parse_loopback_redirect(redirect_uri) else {
        return attempt.ensure_current();
    };
    // One handover at a time.
    let _starting = STARTING.lock().await;
    attempt.ensure_current()?;
    let previous = active().take();
    if let Some(previous) = previous {
        previous.abort();
        // An aborted task ends once its listener and connections are dropped,
        // which frees the port.
        if tokio::time::timeout(STOP_TIMEOUT, previous).await.is_err() {
            log::warn!("the previous OIDC loopback listener is slow to stop");
        }
    }
    let listener = bind_loopback(target.port).await.map_err(|e| {
        format!(
            "Could not listen for the sign-in redirect on 127.0.0.1:{}: {e}",
            target.port
        )
    })?;

    let mut active = active();
    attempt.ensure_current()?;
    *active = Some(tauri::async_runtime::spawn(async move {
        use tauri::Emitter;
        let result = tokio::time::timeout(
            LISTEN_TIMEOUT,
            serve_until_callback(listener, target, expected_state),
        )
        .await;
        match result {
            Ok(Some(callback_url)) => {
                if let Err(e) = app.emit(CALLBACK_EVENT, callback_url) {
                    log::warn!("failed to emit OIDC callback: {e}");
                }
                focus_main_window(&app);
            }
            Ok(None) => log::warn!("OIDC loopback listener stopped without a callback"),
            Err(_) => log::info!("OIDC loopback listener timed out"),
        }
        // Listener is dropped here, closing the port.
    }));
    Ok(())
}

/// Tests that start or cancel WorkFort sign-ins share the statics above.
#[cfg(test)]
pub(crate) static TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[cfg(test)]
mod tests {
    use super::*;

    fn target() -> LoopbackTarget {
        LoopbackTarget {
            port: 16199,
            path: "/auth/callback".into(),
        }
    }

    #[test]
    fn parses_loopback_redirects_only() {
        assert_eq!(
            parse_loopback_redirect("http://127.0.0.1:16199/auth/callback"),
            Some(target())
        );
        assert_eq!(
            parse_loopback_redirect(" http://127.0.0.1:16199/auth/callback "),
            Some(target())
        );
        assert_eq!(
            parse_loopback_redirect("http://localhost:16199/auth/callback"),
            None
        );
        assert_eq!(
            parse_loopback_redirect("http://[::1]:16199/auth/callback"),
            None
        );
        assert_eq!(parse_loopback_redirect("workfort://auth/callback"), None);
        assert_eq!(
            parse_loopback_redirect("https://127.0.0.1:16199/auth/callback"),
            None
        );
        assert_eq!(
            parse_loopback_redirect("http://127.0.0.1/auth/callback"),
            None
        );
        assert_eq!(
            parse_loopback_redirect("http://example.com:16199/auth/callback"),
            None
        );
    }

    #[test]
    fn classifies_callback_requests() {
        let t = target();
        assert_eq!(
            classify_request(
                "GET /auth/callback?code=abc&state=s1 HTTP/1.1\r\nHost: x\r\n\r\n",
                &t,
                "s1"
            ),
            Outcome::Complete {
                callback_url: "http://127.0.0.1:16199/auth/callback?code=abc&state=s1".into()
            }
        );
        assert_eq!(
            classify_request(
                "GET /auth/callback?error=access_denied&state=s1 HTTP/1.1\r\n\r\n",
                &t,
                "s1"
            ),
            Outcome::Complete {
                callback_url: "http://127.0.0.1:16199/auth/callback?error=access_denied&state=s1"
                    .into()
            }
        );
        assert_eq!(
            classify_request(
                "GET /auth/callback?code=abc&state=other HTTP/1.1\r\n\r\n",
                &t,
                "s1"
            ),
            Outcome::BadState
        );
        assert_eq!(
            classify_request("GET /favicon.ico HTTP/1.1\r\n\r\n", &t, "s1"),
            Outcome::NotFound
        );
        assert_eq!(
            classify_request("POST /auth/callback?state=s1 HTTP/1.1\r\n\r\n", &t, "s1"),
            Outcome::NotFound
        );
        assert_eq!(classify_request("", &t, "s1"), Outcome::NotFound);
    }

    #[tokio::test]
    async fn serves_until_matching_callback() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let t = LoopbackTarget {
            port,
            path: "/auth/callback".into(),
        };
        let server = tokio::spawn(serve_until_callback(listener, t, "s1".into()));

        async fn get(port: u16, path: &str) -> String {
            let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            s.write_all(format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").as_bytes())
                .await
                .unwrap();
            let mut out = String::new();
            s.read_to_string(&mut out).await.unwrap();
            out
        }

        // Idle preconnect sockets (no request bytes) must not block the
        // real callback.
        let _idle1 = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let _idle2 = TcpStream::connect(("127.0.0.1", port)).await.unwrap();

        assert!(get(port, "/favicon.ico").await.starts_with("HTTP/1.1 404"));
        assert!(get(port, "/auth/callback?code=x&state=bad")
            .await
            .starts_with("HTTP/1.1 400"));
        let ok = get(port, "/auth/callback?code=x&state=s1").await;
        assert!(ok.starts_with("HTTP/1.1 200"));
        assert!(ok.contains("Sign-in complete"));

        let url = tokio::time::timeout(Duration::from_secs(1), server)
            .await
            .expect("listener stalled")
            .unwrap()
            .unwrap();
        assert_eq!(
            url,
            format!("http://127.0.0.1:{port}/auth/callback?code=x&state=s1")
        );
    }

    #[tokio::test]
    async fn private_listener_replies_when_told() {
        let listener = PrivateListener::bind().await.unwrap();
        let url = format!("{}?code=x&state=s1", listener.redirect_uri());
        let get = tokio::spawn(async move { reqwest::get(url).await.unwrap().text().await });
        let (url, browser) = listener.wait("s1").await;
        assert_eq!(url.path(), "/auth/callback");
        assert!(!get.is_finished());
        browser.reply("Done", "<b>a & b</b>").await;
        let page = get.await.unwrap().unwrap();
        assert!(
            page.contains("<p>&lt;b&gt;a &amp; b&lt;/b&gt;</p>"),
            "{page}"
        );
    }

    fn free_redirect() -> (u16, String) {
        let free = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = free.local_addr().unwrap().port();
        (port, format!("http://127.0.0.1:{port}/auth/callback"))
    }

    #[tokio::test]
    async fn a_new_sign_in_takes_the_port_over_and_closes_old_connections() {
        let _lock = TEST_LOCK.lock().await;
        let app = tauri::test::mock_app();
        let (port, redirect) = free_redirect();
        let first = Attempt::begin();
        start(app.handle().clone(), &redirect, "s1".into(), &first)
            .await
            .unwrap();
        // A browser's idle preconnect, accepted by the first listener: a later
        // connection that got its answer proves that.
        let mut idle = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let probe = reqwest::get(format!("http://127.0.0.1:{port}/x")).await;
        assert_eq!(probe.unwrap().status(), 404);

        let second = Attempt::begin();
        start(app.handle().clone(), &redirect, "s2".into(), &second)
            .await
            .unwrap();
        // Well before READ_TIMEOUT would have closed it.
        let closed = tokio::time::timeout(Duration::from_secs(1), idle.read(&mut [0u8; 1])).await;
        assert!(
            !matches!(closed.expect("old connection still open"), Ok(n) if n > 0),
            "the old listener answered"
        );

        let old = reqwest::get(format!("{redirect}?code=c&state=s1")).await;
        assert_eq!(old.unwrap().status(), 400);
        let new = reqwest::get(format!("{redirect}?code=c&state=s2")).await;
        assert_eq!(new.unwrap().status(), 200);
        cancel();
    }

    #[tokio::test]
    async fn a_late_or_cancelled_sign_in_leaves_the_port_alone() {
        let _lock = TEST_LOCK.lock().await;
        let app = tauri::test::mock_app();
        let (port, redirect) = free_redirect();
        let late = Attempt::begin();
        let newer = Attempt::begin();
        start(app.handle().clone(), &redirect, "new".into(), &newer)
            .await
            .unwrap();
        assert!(start(app.handle().clone(), &redirect, "late".into(), &late)
            .await
            .is_err());
        let page = reqwest::get(format!("{redirect}?code=c&state=late")).await;
        assert_eq!(page.unwrap().status(), 400, "the newer listener is gone");

        let cancelled = Attempt::begin();
        cancel();
        assert!(
            start(app.handle().clone(), &redirect, "s".into(), &cancelled)
                .await
                .is_err()
        );
        bind_loopback(port).await.expect("cancel frees the port");
    }

    /// Fails the first `failures` accepts (like EMFILE), then delegates.
    struct FlakyListener {
        inner: TcpListener,
        failures: std::sync::atomic::AtomicUsize,
    }

    impl Accept for FlakyListener {
        async fn accept_stream(&self) -> std::io::Result<TcpStream> {
            use std::sync::atomic::Ordering;
            if self
                .failures
                .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1))
                .is_ok()
            {
                return Err(std::io::Error::from_raw_os_error(24)); // EMFILE
            }
            self.inner.accept_stream().await
        }
    }

    #[tokio::test]
    async fn survives_transient_accept_errors() {
        let inner = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = inner.local_addr().unwrap().port();
        let listener = FlakyListener {
            inner,
            failures: 3.into(),
        };
        let t = LoopbackTarget {
            port,
            path: "/auth/callback".into(),
        };
        let server = tokio::spawn(serve_until_callback(listener, t, "s1".into()));

        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(b"GET /auth/callback?code=x&state=s1 HTTP/1.1\r\n\r\n")
            .await
            .unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).await.unwrap();
        assert!(out.starts_with("HTTP/1.1 200"));

        let url = tokio::time::timeout(Duration::from_secs(2), server)
            .await
            .expect("listener stalled")
            .unwrap()
            .expect("listener ended on a transient accept error");
        assert_eq!(
            url,
            format!("http://127.0.0.1:{port}/auth/callback?code=x&state=s1")
        );
    }
}
