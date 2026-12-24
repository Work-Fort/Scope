//! Decides where links in the app's only window go.
//!
//! The window shows the app and nothing else. Links that leave it open in the
//! system browser, whether they navigate the window or ask for a new one
//! (`target="_blank"`, `window.open`), which WebKitGTK drops unless a handler
//! takes them. Files on the loopback media proxy are saved instead
//! (`media_download.rs`): their address is signed and must not reach the
//! browser.
//!
//! On desktop the window's own navigation handlers apply these rules
//! ([`install`]). The Android WebView reports no new-window requests to Rust,
//! so there the shell catches the clicks and `window.open` calls itself
//! (`installExternalLinkHandler` in `web/shell/src/lib/mobile.ts`) and hands
//! each address to [`open_link`], which applies the same rules. Android opens
//! links with an `ACTION_VIEW` intent (`ExternalLinks.kt`).
//!
//! All of this happens in Rust, so the page needs no permission to open URLs.

use std::time::Duration;

use tauri::{AppHandle, Manager, Runtime};
use url::Url;

#[cfg(any(desktop, target_os = "android"))]
use crate::media_download;
use crate::proxy::AppState;

/// Where the app itself is served from (Linux/macOS, Windows).
const APP_ORIGINS: [&str; 3] = [
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LinkAction {
    /// Let the window load it.
    Allow,
    /// Open it in the system browser.
    OpenExternal,
    /// It is on the media proxy: save the file.
    SaveMedia,
    /// Do nothing.
    Block,
}

/// What the rules need to know about this run of the app.
struct LinkPolicy {
    app_origins: Vec<Url>,
    media_port: Option<u16>,
}

impl LinkPolicy {
    /// `dev_url` is the dev server, when it serves the app.
    fn new(dev_url: Option<Url>, media_port: Option<u16>) -> Self {
        let app_origins = APP_ORIGINS
            .iter()
            .filter_map(|origin| Url::parse(origin).ok())
            .chain(dev_url)
            .collect();
        Self {
            app_origins,
            media_port,
        }
    }

    /// Compares by hand because `Url::origin` is opaque for `tauri://`.
    fn is_app(&self, url: &Url) -> bool {
        self.app_origins.iter().any(|app| {
            app.scheme() == url.scheme()
                && app.host_str() == url.host_str()
                && app.port_or_known_default() == url.port_or_known_default()
        })
    }

    /// The proxy also answers to `localhost`.
    fn is_media_proxy(&self, url: &Url) -> bool {
        matches!(url.host_str(), Some("127.0.0.1" | "localhost"))
            && url.port().is_some()
            && url.port() == self.media_port
    }

    /// A navigation of the window, or of a frame in it. Service UIs need no
    /// origin of their own: the app serves them below its own origin.
    fn navigation(&self, url: &Url) -> LinkAction {
        let in_app = match url.scheme() {
            "about" => matches!(url.path(), "blank" | "srcdoc"),
            // Files the page made itself.
            "blob" => Url::parse(url.path()).is_ok_and(|inner| self.is_app(&inner)),
            _ => self.is_app(url),
        };
        if in_app {
            LinkAction::Allow
        } else {
            self.leaving(url)
        }
    }

    /// A request for a new window. The app never opens a second one. Android
    /// reports none (see the module docs).
    #[cfg(any(desktop, test))]
    fn new_window(&self, url: &Url) -> LinkAction {
        if self.is_app(url) {
            LinkAction::Block
        } else {
            self.leaving(url)
        }
    }

    fn leaving(&self, url: &Url) -> LinkAction {
        if self.is_media_proxy(url) {
            LinkAction::SaveMedia
        } else if matches!(url.scheme(), "http" | "https" | "mailto") {
            LinkAction::OpenExternal
        } else {
            LinkAction::Block
        }
    }
}

impl LinkAction {
    fn as_str(self) -> &'static str {
        match self {
            LinkAction::Allow => "allow",
            LinkAction::OpenExternal => "open_external",
            LinkAction::SaveMedia => "save_media",
            LinkAction::Block => "block",
        }
    }
}

/// The rules for this run of the app. `AppState` must already be managed and
/// its media proxy started.
fn policy_for<R: Runtime>(app: &AppHandle<R>) -> LinkPolicy {
    let dev_url = app.config().build.dev_url.clone();
    let media_port = app
        .try_state::<AppState>()
        .and_then(|state| state.media_proxy.get().map(|m| m.port));
    LinkPolicy::new(dev_url.filter(|_| tauri::is_dev()), media_port)
}

/// Makes the window being built follow the rules above. `AppState` must already
/// be managed and its media proxy started.
#[cfg(desktop)]
pub fn install<'a, R: Runtime>(
    builder: tauri::WebviewWindowBuilder<'a, R, AppHandle<R>>,
    app: &AppHandle<R>,
) -> tauri::WebviewWindowBuilder<'a, R, AppHandle<R>> {
    use tauri::webview::NewWindowResponse;
    let (nav_policy, nav_app) = (policy_for(app), app.clone());
    let (window_policy, window_app) = (policy_for(app), app.clone());
    builder
        .on_navigation(move |url| {
            let action = nav_policy.navigation(url);
            perform(&nav_app, action, url);
            action == LinkAction::Allow
        })
        .on_new_window(move |url, _features| {
            perform(&window_app, window_policy.new_window(&url), &url);
            NewWindowResponse::Deny
        })
}

/// Follows a link the page caught leaving the app (Android, see the module
/// docs): opens it in the system browser, saves a media file, or drops it.
/// Returns what was done (`allow`, `open_external`, `save_media`, `block`);
/// on `allow` nothing happens and the page may load the address itself.
#[tauri::command]
pub fn open_link<R: Runtime>(app: AppHandle<R>, url: String) -> Result<&'static str, String> {
    let url = Url::parse(url.trim()).map_err(|_| "invalid URL".to_string())?;
    let action = policy_for(&app).navigation(&url);
    perform(&app, action, &url);
    Ok(action.as_str())
}

/// Opens `url` with the system's handler for it: the default browser for
/// http(s), the mail app for `mailto:`. Callers check the scheme.
pub fn open_external<R: Runtime>(app: &AppHandle<R>, url: &Url) -> Result<(), String> {
    #[cfg(desktop)]
    {
        use tauri_plugin_opener::OpenerExt;
        app.opener()
            .open_url(url.as_str(), None::<&str>)
            .map_err(|e| e.to_string())
    }
    #[cfg(target_os = "android")]
    {
        crate::android_bridge::call_activity(app, "openExternalUrl", vec![url.to_string()])
    }
    #[cfg(not(any(desktop, target_os = "android")))]
    {
        let _ = (app, url);
        Err("opening links is not supported on this platform".into())
    }
}

/// How long the system may take to start the browser before the caller gets an
/// error it can show.
const OPEN_TIMEOUT: Duration = Duration::from_secs(10);

/// [`open_external`] for commands: starting the browser's launcher can block,
/// and on the main thread that would freeze the window and every reply to the
/// page.
pub async fn open_external_off_main<R: Runtime>(app: AppHandle<R>, url: Url) -> Result<(), String> {
    run_blocking(OPEN_TIMEOUT, move || open_external(&app, &url)).await
}

async fn run_blocking(
    limit: Duration,
    open: impl FnOnce() -> Result<(), String> + Send + 'static,
) -> Result<(), String> {
    match tokio::time::timeout(limit, tauri::async_runtime::spawn_blocking(open)).await {
        Ok(Ok(result)) => result,
        Ok(Err(e)) => Err(format!("could not start the browser: {e}")),
        Err(_) => Err("the browser did not start in time".into()),
    }
}

/// Logs name only the scheme: addresses may hold secrets.
fn perform<R: Runtime>(app: &AppHandle<R>, action: LinkAction, url: &Url) {
    match action {
        LinkAction::Allow => {}
        LinkAction::OpenExternal => {
            if open_external(app, url).is_err() {
                log::warn!("could not open a {}: link in the browser", url.scheme());
            }
        }
        #[cfg(any(desktop, target_os = "android"))]
        LinkAction::SaveMedia => media_download::start(app, url),
        #[cfg(not(any(desktop, target_os = "android")))]
        LinkAction::SaveMedia => log::warn!("cannot save media files on this platform"),
        LinkAction::Block => log::warn!("blocked a {}: link", url.scheme()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_browser_launch_reports_errors_and_never_hangs() {
        let limit = Duration::from_secs(5);
        assert_eq!(run_blocking(limit, || Ok(())).await, Ok(()));
        let failed = run_blocking(limit, || Err("no browser".into())).await;
        assert_eq!(failed, Err("no browser".into()));

        let (release, blocked) = std::sync::mpsc::channel::<()>();
        let hung = run_blocking(Duration::from_millis(20), move || {
            let _ = blocked.recv();
            Ok(())
        });
        assert!(hung.await.unwrap_err().contains("in time"));
        drop(release);
    }

    const MEDIA_PORT: u16 = 45671;
    const MEDIA: &str =
        "http://127.0.0.1:45671/forts/default/api/sharkfin/media/att_1?exp=1&disp=attachment&sig=a";

    fn policy() -> LinkPolicy {
        LinkPolicy::new(None, Some(MEDIA_PORT))
    }

    fn navigation(url: &str) -> LinkAction {
        policy().navigation(&Url::parse(url).unwrap())
    }

    fn new_window(url: &str) -> LinkAction {
        policy().new_window(&Url::parse(url).unwrap())
    }

    #[test]
    fn the_app_stays_in_its_window_and_gets_no_second_one() {
        for url in [
            "tauri://localhost/",
            "tauri://localhost/forts/default/chat?x=1#y",
            "http://tauri.localhost/forts/default/api/sharkfin/ui/remoteEntry.js",
            "https://tauri.localhost/chat",
        ] {
            assert_eq!(navigation(url), LinkAction::Allow, "{url}");
            assert_eq!(new_window(url), LinkAction::Block, "{url}");
        }
    }

    #[test]
    fn empty_frames_and_the_apps_own_blobs_load() {
        for url in [
            "about:blank",
            "about:srcdoc",
            "blob:tauri://localhost/2b5a7f9e-0000-0000-0000-000000000000",
            "blob:http://tauri.localhost/2b5a7f9e-0000-0000-0000-000000000000",
        ] {
            assert_eq!(navigation(url), LinkAction::Allow, "{url}");
            assert_eq!(new_window(url), LinkAction::Block, "{url}");
        }
    }

    #[test]
    fn external_links_open_in_the_browser() {
        for url in [
            "https://example.com/",
            "http://example.com/page?q=1",
            "mailto:someone@example.com",
            "https://idp.example.com/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A1234%2Fcb",
            // Look-alikes of the app and of the media proxy.
            "https://tauri.localhost.example.com/",
            "http://tauri.localhost:8080/",
            "http://localhost:5173/",
            "http://127.0.0.1:45672/",
            "http://127.0.0.1/",
            "http://example.com:45671/",
        ] {
            assert_eq!(navigation(url), LinkAction::OpenExternal, "{url}");
            assert_eq!(new_window(url), LinkAction::OpenExternal, "{url}");
        }
    }

    #[test]
    fn an_app_launch_ticket_survives_parsing() {
        let launch = "https://k7q2m9.apps.example/.well-known/workfort/app-launch/#aB3_-x.Y~9";
        assert_eq!(Url::parse(launch).unwrap().as_str(), launch);
        assert_eq!(navigation(launch), LinkAction::OpenExternal);
    }

    #[test]
    fn other_schemes_are_blocked() {
        for url in [
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,<script>1</script>",
            "about:config",
            "blob:https://example.com/abc",
            "tauri://example/",
            "tel:123",
            "ssh://host",
            "vscode://file/x",
        ] {
            assert_eq!(navigation(url), LinkAction::Block, "{url}");
            assert_eq!(new_window(url), LinkAction::Block, "{url}");
        }
    }

    #[test]
    fn the_media_address_never_reaches_the_browser() {
        // `start` decides which of these is a file; none may be opened.
        for url in [
            MEDIA,
            "http://127.0.0.1:45671/",
            "http://127.1:45671/x",
            "https://127.0.0.1:45671/x",
            "http://localhost:45671/x",
        ] {
            assert_eq!(navigation(url), LinkAction::SaveMedia, "{url}");
            assert_eq!(new_window(url), LinkAction::SaveMedia, "{url}");
        }
    }

    #[test]
    fn without_a_media_proxy_no_address_is_special() {
        let policy = LinkPolicy::new(None, None);
        let url = Url::parse("http://127.0.0.1/x").unwrap();
        assert_eq!(policy.navigation(&url), LinkAction::OpenExternal);
    }

    #[test]
    fn the_dev_server_is_the_app_only_when_it_serves_it() {
        let dev = Url::parse("http://localhost:5173").unwrap();
        let chat = Url::parse("http://localhost:5173/chat").unwrap();
        let other = Url::parse("http://localhost:5174/").unwrap();
        let policy = LinkPolicy::new(Some(dev), None);
        assert_eq!(policy.navigation(&chat), LinkAction::Allow);
        assert_eq!(policy.new_window(&chat), LinkAction::Block);
        assert_eq!(policy.navigation(&other), LinkAction::OpenExternal);
    }

    #[test]
    fn links_from_the_page_follow_the_same_rules() {
        let app = tauri::test::mock_app();
        let open = |url: &str| open_link(app.handle().clone(), url.to_string());
        assert_eq!(open("tauri://localhost/chat"), Ok("allow"));
        assert_eq!(open("javascript:alert(1)"), Ok("block"));
        assert_eq!(open("file:///etc/passwd"), Ok("block"));
        assert_eq!(open("data:text/html,x"), Ok("block"));
        assert!(open("not a url").is_err());
    }
}
