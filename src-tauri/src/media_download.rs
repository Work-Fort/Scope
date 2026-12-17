//! Saves Sharkfin files the user clicks in the app.
//!
//! A click on a signed media link would navigate the app's only window to the
//! file. `external_links.rs` refuses every navigation to the loopback media
//! proxy (`media_proxy.rs`) and hands the address to [`start`], which streams
//! the file to the Downloads folder.
//!
//! On desktop the file goes straight to the Downloads folder and a desktop
//! notification tells the result. Android apps cannot write there directly:
//! the file is streamed to the app's cache, and `MainActivity.publishDownload`
//! (`MediaDownloads.kt`) moves it to Downloads through `MediaStore` and shows a
//! toast.

use std::path::{Path, PathBuf};

use futures_util::StreamExt;
use percent_encoding::percent_decode_str;
use reqwest::header::{HeaderMap, CONTENT_DISPOSITION};
use tauri::{AppHandle, Manager, Runtime};
use tokio::io::AsyncWriteExt;

use crate::media_proxy;
use crate::proxy::AppState;

const FALLBACK_NAME: &str = "download";
/// Longest file name, in bytes (most file systems allow 255).
const MAX_NAME: usize = 200;

/// Saves the file behind a loopback media URL in the background. Ignores
/// addresses that are not a signed media link.
pub fn start<R: Runtime>(app: &AppHandle<R>, url: &url::Url) {
    let state = app.state::<AppState>().inner().clone();
    if media_proxy::is_media_url(&state, url) {
        tauri::async_runtime::spawn(download(app.clone(), state, url.clone()));
    }
}

#[cfg(desktop)]
async fn download<R: Runtime>(app: AppHandle<R>, state: AppState, url: url::Url) {
    let dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().home_dir().map(|home| home.join("Downloads")));
    let result = match dir {
        Ok(dir) => save(&state, &url, &dir).await,
        Err(e) => Err(format!("no Downloads folder: {e}")),
    };
    let (title, body) = match result {
        Ok(path) => (
            "Download finished".to_string(),
            path.to_string_lossy().into_owned(),
        ),
        Err(e) => {
            log::warn!("media download failed: {e}");
            ("Download failed".to_string(), e)
        }
    };
    if let Err(e) = crate::desktop_notify::show(&app, title, Some(body), None) {
        log::warn!("failed to announce download: {e}");
    }
}

/// Folder in the app's cache that holds files until Android publishes them.
#[cfg(target_os = "android")]
const ANDROID_STAGING_DIR: &str = "media-downloads";

#[cfg(target_os = "android")]
async fn download<R: Runtime>(app: AppHandle<R>, state: AppState, url: url::Url) {
    use crate::android_bridge::call_activity;
    let result = match app.path().app_cache_dir() {
        Ok(cache) => {
            // Immediate feedback: large files can take a while to stream.
            if let Err(e) = call_activity(&app, "showToast", vec!["Downloading…".to_string()]) {
                log::warn!("failed to show download toast: {e}");
            }
            save(&state, &url, &cache.join(ANDROID_STAGING_DIR)).await
        }
        Err(e) => Err(format!("no cache folder: {e}")),
    };
    let call = match result {
        Ok(path) => call_activity(
            &app,
            "publishDownload",
            vec![path.to_string_lossy().into_owned()],
        ),
        Err(e) => {
            log::warn!("media download failed: {e}");
            call_activity(&app, "showToast", vec!["Download failed".to_string()])
        }
    };
    if let Err(e) = call {
        log::warn!("failed to publish download: {e}");
    }
}

/// Streams the file behind a loopback media URL into `dir` and returns its path.
/// The final name appears only once the file is complete.
pub async fn save(state: &AppState, url: &url::Url, dir: &Path) -> Result<PathBuf, String> {
    let resp = media_proxy::open_media_url(state, url)
        .await
        .ok_or("not a media link")?
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("the server answered {}", resp.status()));
    }
    let name = file_name(resp.headers());
    tokio::fs::create_dir_all(dir)
        .await
        .map_err(|e| e.to_string())?;
    let (part, mut file) = create_unique(dir, &format!("{name}.part")).await?;
    let result = async {
        let mut body = resp.bytes_stream();
        while let Some(chunk) = body.next().await {
            let chunk = chunk.map_err(|e| e.to_string())?;
            file.write_all(&chunk).await.map_err(|e| e.to_string())?;
        }
        file.flush().await.map_err(|e| e.to_string())?;
        // Reserve a free name, then replace the empty file.
        let (path, _) = create_unique(dir, &name).await?;
        if let Err(e) = tokio::fs::rename(&part, &path).await {
            let _ = tokio::fs::remove_file(&path).await;
            return Err(e.to_string());
        }
        Ok(path)
    }
    .await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(&part).await;
    }
    result
}

/// Creates `name` in `dir`, or `name (1)`, `name (2)`, ... if it exists.
async fn create_unique(dir: &Path, name: &str) -> Result<(PathBuf, tokio::fs::File), String> {
    let (stem, ext) = split_ext(name);
    for n in 0..1000 {
        let path = match n {
            0 => dir.join(name),
            n => dir.join(format!("{stem} ({n}){ext}")),
        };
        match tokio::fs::File::create_new(&path).await {
            Ok(file) => return Ok((path, file)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    Err(format!("too many files named {name}"))
}

/// Splits `a.png` into `a` and `.png`.
fn split_ext(name: &str) -> (&str, &str) {
    match name.rfind('.') {
        Some(i) if i > 0 => name.split_at(i),
        _ => (name, ""),
    }
}

/// The name in `Content-Disposition`, made safe to create in a folder.
fn file_name(headers: &HeaderMap) -> String {
    headers
        .get(CONTENT_DISPOSITION)
        .and_then(|v| std::str::from_utf8(v.as_bytes()).ok())
        .and_then(disposition_name)
        .and_then(|n| sanitize(&n))
        .unwrap_or_else(|| FALLBACK_NAME.to_string())
}

/// `filename*` (RFC 8187, UTF-8) if present, else `filename`.
fn disposition_name(value: &str) -> Option<String> {
    let mut plain = None;
    for (key, value) in disposition_params(value) {
        if key.eq_ignore_ascii_case("filename*") {
            let mut parts = value.splitn(3, '\'');
            let (charset, _lang, encoded) = (parts.next()?, parts.next(), parts.next());
            if let (true, Some(encoded)) = (charset.eq_ignore_ascii_case("utf-8"), encoded) {
                if let Ok(name) = percent_decode_str(encoded).decode_utf8() {
                    return Some(name.into_owned());
                }
            }
        } else if key.eq_ignore_ascii_case("filename") {
            plain = Some(value);
        }
    }
    plain
}

/// The `key=value` parameters, with quoted strings unquoted.
fn disposition_params(value: &str) -> Vec<(String, String)> {
    let (mut sections, mut current) = (Vec::new(), String::new());
    let (mut quoted, mut escaped) = (false, false);
    for c in value.chars() {
        match c {
            _ if escaped => {
                current.push(c);
                escaped = false;
            }
            '\\' if quoted => escaped = true,
            '"' => quoted = !quoted,
            ';' if !quoted => sections.push(std::mem::take(&mut current)),
            _ => current.push(c),
        }
    }
    sections.push(current);
    sections
        .iter()
        .filter_map(|s| s.split_once('='))
        .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
        .collect()
}

/// A plain file name: no folders, control or reserved characters, no leading
/// dots (hidden files), bounded length. `None` if nothing is left.
fn sanitize(name: &str) -> Option<String> {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    let clean: String = base
        .chars()
        .filter(|c| !c.is_control())
        .map(|c| if "<>:\"|?*".contains(c) { '_' } else { c })
        .collect();
    let clean = clean
        .trim_start_matches(['.', ' '])
        .trim_end_matches(['.', ' ']);
    if clean.is_empty() {
        return None;
    }
    if clean.len() <= MAX_NAME {
        return Some(clean.to_string());
    }
    let (stem, ext) = split_ext(clean);
    let ext = if ext.len() <= 20 { ext } else { "" };
    let mut end = MAX_NAME - ext.len();
    while !stem.is_char_boundary(end) {
        end -= 1;
    }
    Some(format!("{}{ext}", &stem[..end]))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn name(disposition: &str) -> String {
        let mut h = HeaderMap::new();
        h.insert(
            CONTENT_DISPOSITION,
            reqwest::header::HeaderValue::from_bytes(disposition.as_bytes()).unwrap(),
        );
        file_name(&h)
    }

    #[test]
    fn reads_the_name_from_content_disposition() {
        assert_eq!(name("attachment; filename=a.png"), "a.png");
        assert_eq!(name(r#"attachment; filename="a; \"b\".png""#), "a; _b_.png");
        assert_eq!(
            name("attachment; filename=\"x.png\"; filename*=UTF-8''caf%C3%A9%20%281%29.png"),
            "café (1).png"
        );
        assert_eq!(name("attachment"), FALLBACK_NAME);
        assert_eq!(file_name(&HeaderMap::new()), FALLBACK_NAME);
    }

    #[test]
    fn names_cannot_leave_the_folder_or_hide() {
        assert_eq!(name("attachment; filename=\"../../.bashrc\""), "bashrc");
        assert_eq!(
            name("attachment; filename*=UTF-8''..%2F..%2Fetc%2Fpasswd"),
            "passwd"
        );
        assert_eq!(
            name("attachment; filename*=UTF-8''C%3A%5Cx%5Cy.exe"),
            "y.exe"
        );
        assert_eq!(name("attachment; filename=\"..\""), FALLBACK_NAME);
        let long = name(&format!("attachment; filename={}.jpeg", "é".repeat(300)));
        assert!(long.len() <= MAX_NAME && long.ends_with(".jpeg"), "{long}");
    }
}
