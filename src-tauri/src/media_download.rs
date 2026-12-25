//! Saves Sharkfin files the user clicks in the app.
//!
//! A click on a signed media link would navigate the app's only window to the
//! file. `external_links.rs` refuses every navigation to the loopback media
//! proxy (`media_proxy.rs`) and hands the address to [`start`], which streams
//! the file to the Downloads folder (on iOS, the app's Documents folder).
//!
//! Transfers go through Scope's own client (never Android's `DownloadManager`,
//! which runs in another process and can neither trust a fort's private CA nor
//! reach the loopback proxy). A dropped connection is resumed with `Range` +
//! `If-Range` when the server advertises `Accept-Ranges: bytes`, with bounded
//! exponential backoff ([`Retry`]).
//!
//! On desktop the file goes straight to the Downloads folder, on iOS to the
//! app's Documents folder, and the shell shows the progress ([`in_app`]).
//! Android apps cannot write to Downloads directly: the file is streamed to the app's cache while `MediaDownloadService`
//! (Kotlin) shows a progress notification with a Cancel button; then
//! `MediaDownloads.kt` moves it to Downloads through `MediaStore` and posts a
//! completion (or failure + Retry) notification. Cancel and Retry come back
//! through the JNI functions in [`android`].

use std::path::{Path, PathBuf};
use std::time::Duration;

use futures_util::StreamExt;
use percent_encoding::percent_decode_str;
use reqwest::header::{
    HeaderMap, ACCEPT_RANGES, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE,
    ETAG, LAST_MODIFIED,
};
use reqwest::StatusCode;
use tauri::{AppHandle, Manager, Runtime};
use tokio::io::{AsyncSeekExt, AsyncWriteExt};
use tokio::sync::watch;
use tokio::time::Instant;

use crate::media_proxy;
use crate::proxy::AppState;

#[cfg(not(target_os = "android"))]
pub mod in_app;

const FALLBACK_NAME: &str = "download";
/// Longest file name, in bytes (most file systems allow 255).
const MAX_NAME: usize = 200;
/// Suffix of files still being written. Except on Android they are in a folder
/// the user sees; on desktop, browsers have `.part` files of their own there.
#[cfg(not(target_os = "android"))]
const PART_SUFFIX: &str = ".workfort.part";
#[cfg(target_os = "android")]
const PART_SUFFIX: &str = ".part";
/// Least time between two progress events.
pub const PROGRESS_INTERVAL: Duration = Duration::from_millis(500);

/// Bytes that moved are reported at least this often, even within the same
/// percent: a large file would otherwise show an old speed for a long time.
pub const REFRESH_INTERVAL: Duration = Duration::from_secs(2);

/// Without a byte for this long, the last speed no longer holds.
pub const STALL_AFTER: Duration = Duration::from_secs(5);

/// Saves the file behind a loopback media URL in the background. Ignores
/// addresses that are not a signed media link.
pub fn start<R: Runtime>(app: &AppHandle<R>, url: &url::Url) {
    let state = app.state::<AppState>().inner().clone();
    if media_proxy::is_media_url(&state, url) {
        #[cfg(not(target_os = "android"))]
        in_app::start(app, state, url.clone());
        #[cfg(target_os = "android")]
        android::start(app.clone(), state, url.clone());
    }
}

/// Stops a download from outside (the Cancel button). Clones share the flag.
#[derive(Clone, Debug)]
pub struct Cancel(std::sync::Arc<watch::Sender<bool>>);

impl Default for Cancel {
    fn default() -> Self {
        Self(std::sync::Arc::new(watch::channel(false).0))
    }
}

impl Cancel {
    pub fn cancel(&self) {
        self.0.send_replace(true);
    }

    pub fn is_cancelled(&self) -> bool {
        *self.0.borrow()
    }

    /// Resolves once [`Cancel::cancel`] was called (at once if it already was).
    pub async fn cancelled(&self) {
        let mut rx = self.0.subscribe();
        // The sender lives in `self`, so this only ends by cancellation.
        let _ = rx.wait_for(|c| *c).await;
    }
}

/// Bytes written so far, the full size when the server told it, and the
/// speed once measured (never 0; `None` while reconnecting or stalled).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Progress {
    pub downloaded: u64,
    pub total: Option<u64>,
    pub bytes_per_sec: Option<u64>,
}

impl Progress {
    /// Whole percent done, if the size is known.
    pub fn percent(&self) -> Option<u8> {
        let total = self.total.filter(|t| *t > 0)?;
        Some((self.downloaded.min(total) * 100 / total) as u8)
    }
}

/// What a running download reports.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Event {
    /// The server answered; the file will be saved under this name.
    Named(String),
    Progress(Progress),
}

/// Smoothed download speed: a moving average that weighs each sample by the
/// time it covers, so the size and pace of the chunks don't matter.
#[derive(Debug, Default)]
pub struct SpeedMeter {
    /// Start of the current sample: when, and the bytes written by then.
    mark: Option<(Instant, u64)>,
    rate: Option<f64>,
}

impl SpeedMeter {
    /// Least time one sample covers; chunks arrive far more often.
    const SAMPLE: Duration = Duration::from_millis(500);
    /// Time constant of the average: how long an old speed keeps its weight.
    const SMOOTHING: Duration = Duration::from_secs(3);

    /// Records that `downloaded` bytes are written at `now`. The first call
    /// (also after [`reset`](Self::reset)) only starts the clock, so waiting
    /// for the server doesn't count.
    pub fn record(&mut self, downloaded: u64, now: Instant) {
        let Some((at, bytes)) = self.mark else {
            self.mark = Some((now, downloaded));
            return;
        };
        let elapsed = now.duration_since(at);
        if elapsed < Self::SAMPLE {
            return;
        }
        let secs = elapsed.as_secs_f64();
        let sample = downloaded.saturating_sub(bytes) as f64 / secs;
        self.rate = Some(match self.rate {
            None => sample,
            Some(rate) => {
                let keep = (-secs / Self::SMOOTHING.as_secs_f64()).exp();
                rate * keep + sample * (1.0 - keep)
            }
        });
        self.mark = Some((now, downloaded));
    }

    /// Bytes per second, once measured and not 0.
    pub fn bytes_per_sec(&self) -> Option<u64> {
        self.rate.map(|r| r.round() as u64).filter(|r| *r > 0)
    }

    /// Forgets the speed (reconnecting, stalled). Returns whether one was known.
    pub fn reset(&mut self) -> bool {
        let known = self.bytes_per_sec().is_some();
        *self = Self::default();
        known
    }
}

/// Limits progress events: at most one per `interval`, and with a known size
/// only when the whole percentage moved or [`REFRESH_INTERVAL`] passed (an
/// unknown size reports the bytes).
/// Notification updates beyond a few per second are dropped by Android anyway.
#[derive(Debug)]
pub struct Throttle {
    interval: Duration,
    last: Option<(Instant, Option<u8>, u64)>,
}

impl Throttle {
    pub fn new(interval: Duration) -> Self {
        Self {
            interval,
            last: None,
        }
    }

    /// Whether `p` should be reported at `now`; remembers it if so.
    pub fn should_emit(&mut self, p: Progress, now: Instant) -> bool {
        let pct = p.percent();
        let emit = match self.last {
            None => true,
            Some((at, last_pct, last_bytes)) => {
                let since = now.duration_since(at);
                since >= self.interval
                    && last_bytes != p.downloaded
                    && (pct.is_none() || last_pct != pct || since >= REFRESH_INTERVAL)
            }
        };
        if emit {
            self.last = Some((now, pct, p.downloaded));
        }
        emit
    }
}

/// Retries after a dropped connection or a 5xx answer.
#[derive(Debug, Clone, Copy)]
pub struct Retry {
    /// Retries in a row without a byte of progress before giving up.
    pub attempts: u32,
    /// Wait before the first retry; doubles each time up to `max_delay`.
    pub base_delay: Duration,
    pub max_delay: Duration,
}

impl Default for Retry {
    fn default() -> Self {
        Self {
            attempts: 5,
            base_delay: Duration::from_millis(500),
            max_delay: Duration::from_secs(8),
        }
    }
}

impl Retry {
    /// Wait before retry number `n` (1-based).
    pub fn delay(&self, n: u32) -> Duration {
        let factor = 1u32.checked_shl(n.saturating_sub(1)).unwrap_or(u32::MAX);
        self.base_delay.saturating_mul(factor).min(self.max_delay)
    }
}

/// Why a download did not finish.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SaveError {
    /// The user cancelled it.
    Cancelled,
    /// The server refused it (expired link, missing file, ...).
    Refused(StatusCode),
    /// Network trouble that outlasted the retries.
    Failed(String),
    /// The file can't be written (disk full, no permission, ...).
    Storage(String),
}

impl SaveError {
    /// Short reason for a notification.
    pub fn reason(&self) -> String {
        match self {
            Self::Cancelled => "Cancelled".into(),
            Self::Refused(s) if matches!(s.as_u16(), 401 | 403 | 410) => "Link expired".into(),
            Self::Refused(s) if s.as_u16() == 404 => "File not found".into(),
            Self::Refused(s) => format!("Server error {}", s.as_u16()),
            Self::Failed(_) => "Network error".into(),
            Self::Storage(_) => "Could not save the file".into(),
        }
    }

    /// Whether trying the same link again might work. An expired or missing
    /// file stays so.
    pub fn retryable(&self) -> bool {
        match self {
            Self::Cancelled => false,
            Self::Refused(s) => !matches!(s.as_u16(), 401 | 403 | 404 | 410 | 416),
            Self::Failed(_) | Self::Storage(_) => true,
        }
    }
}

impl std::fmt::Display for SaveError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Cancelled => f.write_str("cancelled"),
            Self::Refused(s) => write!(f, "the server answered {s}"),
            Self::Failed(e) | Self::Storage(e) => f.write_str(e),
        }
    }
}

/// A finished download.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Saved {
    pub path: PathBuf,
    /// The server's `Content-Type`, if any.
    pub content_type: Option<String>,
}

/// What [`save_with`] needs besides the address.
pub struct Options<'a> {
    pub cancel: Cancel,
    pub retry: Retry,
    /// Normally [`STALL_AFTER`].
    pub stall_after: Duration,
    pub on_event: &'a mut (dyn FnMut(Event) + Send),
}

/// Streams the file behind a loopback media URL into `dir` with the default
/// retries and no progress reports.
#[cfg(all(desktop, test))]
pub async fn save(state: &AppState, url: &url::Url, dir: &Path) -> Result<Saved, SaveError> {
    let mut ignore = |_| {};
    let opts = Options {
        cancel: Cancel::default(),
        retry: Retry::default(),
        stall_after: STALL_AFTER,
        on_event: &mut ignore,
    };
    save_with(state, url, dir, opts).await
}

/// What the first answer told about the file, kept to resume it.
struct Part {
    path: PathBuf,
    file: tokio::fs::File,
    name: String,
    content_type: Option<String>,
    total: Option<u64>,
    /// Strong `ETag` or `Last-Modified`, sent as `If-Range`.
    validator: Option<String>,
    /// The server takes `Range: bytes=...`.
    resumable: bool,
}

/// How one request ended.
enum Attempt {
    Done,
    /// Worth retrying (dropped connection, 5xx).
    Transient(String),
}

/// Streams the file behind a loopback media URL into `dir` and returns its path.
/// The final name appears only once the file is complete; the `.part` file is
/// removed on failure or cancellation.
pub async fn save_with(
    state: &AppState,
    url: &url::Url,
    dir: &Path,
    mut opts: Options<'_>,
) -> Result<Saved, SaveError> {
    if !media_proxy::is_media_url(state, url) {
        return Err(SaveError::Failed("not a media link".into()));
    }
    let mut part: Option<Part> = None;
    let result = run(state, url, dir, &mut opts, &mut part).await;
    match (result, part) {
        (Ok(()), Some(p)) => finish(dir, p).await,
        (Ok(()), None) => Err(SaveError::Failed("no response".into())),
        (Err(e), p) => {
            if let Some(p) = p {
                drop(p.file);
                let _ = tokio::fs::remove_file(&p.path).await;
            }
            Err(e)
        }
    }
}

async fn run(
    state: &AppState,
    url: &url::Url,
    dir: &Path,
    opts: &mut Options<'_>,
    part: &mut Option<Part>,
) -> Result<(), SaveError> {
    let mut offset: u64 = 0;
    let mut failures: u32 = 0;
    let mut throttle = Throttle::new(PROGRESS_INTERVAL);
    let mut speed = SpeedMeter::default();
    loop {
        if opts.cancel.is_cancelled() {
            return Err(SaveError::Cancelled);
        }
        let before = offset;
        let meters = (&mut throttle, &mut speed);
        let attempt = request(state, url, dir, opts, part, &mut offset, meters).await?;
        let reason = match attempt {
            Attempt::Done => return Ok(()),
            Attempt::Transient(reason) => reason,
        };
        if offset > before {
            failures = 0;
        }
        failures += 1;
        if failures > opts.retry.attempts {
            return Err(SaveError::Failed(reason));
        }
        log::info!("media download interrupted ({reason}); retry {failures} at byte {offset}");
        // Take the speed off the notification while nothing arrives.
        if speed.reset() {
            (opts.on_event)(Event::Progress(Progress {
                downloaded: offset,
                total: part.as_ref().and_then(|p| p.total),
                bytes_per_sec: None,
            }));
        }
        tokio::select! {
            _ = opts.cancel.cancelled() => return Err(SaveError::Cancelled),
            _ = tokio::time::sleep(opts.retry.delay(failures)) => {}
        }
    }
}

/// Sends one request (ranged when resuming) and streams its body.
async fn request(
    state: &AppState,
    url: &url::Url,
    dir: &Path,
    opts: &mut Options<'_>,
    part: &mut Option<Part>,
    offset: &mut u64,
    (throttle, speed): (&mut Throttle, &mut SpeedMeter),
) -> Result<Attempt, SaveError> {
    let ranged = match part {
        Some(p) if *offset > 0 && p.resumable => {
            Some(range_headers(*offset, p.validator.as_deref()))
        }
        _ => None,
    };
    let headers = ranged.clone().unwrap_or_default();
    let opened = tokio::select! {
        _ = opts.cancel.cancelled() => return Err(SaveError::Cancelled),
        r = media_proxy::open_media_url(state, url, &headers) => r,
    };
    let resp = match opened.ok_or_else(|| SaveError::Failed("not a media link".into()))? {
        Ok(resp) => resp,
        Err(e) => return Ok(Attempt::Transient(e.to_string())),
    };
    let status = resp.status();
    if status.is_server_error() {
        return Ok(Attempt::Transient(format!("the server answered {status}")));
    }
    let h = resp.headers().clone();
    match (part.as_mut(), status) {
        (None, s) if s.is_success() => {
            let name = file_name(&h);
            tokio::fs::create_dir_all(dir)
                .await
                .map_err(|e| SaveError::Storage(e.to_string()))?;
            let (path, file) = create_unique(dir, &name, PART_SUFFIX)
                .await
                .map_err(SaveError::Storage)?;
            (opts.on_event)(Event::Named(name.clone()));
            *part = Some(Part {
                path,
                file,
                name,
                content_type: header_str(&h, CONTENT_TYPE),
                total: full_length(&h, status),
                validator: validator(&h),
                resumable: accepts_ranges(&h, status),
            });
        }
        (None, s) => return Err(SaveError::Refused(s)),
        (Some(p), StatusCode::PARTIAL_CONTENT) if ranged.is_some() => {
            if content_range_start(&h) != Some(*offset) {
                // Not the bytes we asked for: start over without Range.
                p.resumable = false;
                restart(p, offset).await?;
                return Ok(Attempt::Transient("unexpected Content-Range".into()));
            }
            if let Some(total) = full_length(&h, status) {
                p.total = Some(total);
            }
        }
        (Some(p), StatusCode::RANGE_NOT_SATISFIABLE) if ranged.is_some() => {
            // Everything was already there (the drop came after the last byte).
            if p.total == Some(*offset) {
                return Ok(Attempt::Done);
            }
            return Err(SaveError::Refused(status));
        }
        (Some(p), StatusCode::OK) => {
            // Range declined or the file changed (If-Range): restart cleanly.
            restart(p, offset).await?;
            p.total = full_length(&h, status);
            p.validator = validator(&h);
            p.resumable = accepts_ranges(&h, status);
        }
        (Some(_), s) => return Err(SaveError::Refused(s)),
    }
    let p = part.as_mut().expect("set above");
    let mut body = resp.bytes_stream();
    loop {
        let chunk = tokio::select! {
            _ = opts.cancel.cancelled() => return Err(SaveError::Cancelled),
            c = body.next() => c,
            _ = tokio::time::sleep(opts.stall_after), if speed.bytes_per_sec().is_some() => {
                speed.reset();
                (opts.on_event)(Event::Progress(Progress {
                    downloaded: *offset,
                    total: p.total,
                    bytes_per_sec: None,
                }));
                continue;
            }
        };
        match chunk {
            Some(Ok(chunk)) => {
                p.file
                    .write_all(&chunk)
                    .await
                    .map_err(|e| SaveError::Storage(e.to_string()))?;
                *offset += chunk.len() as u64;
                let now = Instant::now();
                speed.record(*offset, now);
                let progress = Progress {
                    downloaded: *offset,
                    total: p.total,
                    bytes_per_sec: speed.bytes_per_sec(),
                };
                if throttle.should_emit(progress, now) {
                    (opts.on_event)(Event::Progress(progress));
                }
            }
            Some(Err(e)) => return Ok(Attempt::Transient(e.to_string())),
            None => break,
        }
    }
    p.file
        .flush()
        .await
        .map_err(|e| SaveError::Storage(e.to_string()))?;
    match p.total {
        Some(total) if *offset < total => Ok(Attempt::Transient(format!(
            "connection closed at {offset} of {total} bytes"
        ))),
        _ => {
            (opts.on_event)(Event::Progress(Progress {
                downloaded: *offset,
                total: p.total,
                bytes_per_sec: speed.bytes_per_sec(),
            }));
            Ok(Attempt::Done)
        }
    }
}

/// Empties the `.part` file to write it again from the first byte.
async fn restart(p: &mut Part, offset: &mut u64) -> Result<(), SaveError> {
    let fail = |e: std::io::Error| SaveError::Storage(e.to_string());
    p.file.set_len(0).await.map_err(fail)?;
    p.file
        .seek(std::io::SeekFrom::Start(0))
        .await
        .map_err(fail)?;
    *offset = 0;
    Ok(())
}

/// Gives the complete `.part` file its final, free name.
async fn finish(dir: &Path, p: Part) -> Result<Saved, SaveError> {
    let Part {
        path: part,
        file,
        name,
        content_type,
        ..
    } = p;
    drop(file);
    let result = async {
        // Reserve a free name, then replace the empty file.
        let (path, _) = create_unique(dir, &name, "").await?;
        if let Err(e) = tokio::fs::rename(&part, &path).await {
            let _ = tokio::fs::remove_file(&path).await;
            return Err(e.to_string());
        }
        Ok(path)
    }
    .await;
    match result {
        Ok(path) => Ok(Saved { path, content_type }),
        Err(e) => {
            let _ = tokio::fs::remove_file(&part).await;
            Err(SaveError::Storage(e))
        }
    }
}

/// `Range` (and `If-Range` with a validator) to resume at `offset`.
fn range_headers(offset: u64, validator: Option<&str>) -> Vec<(String, String)> {
    let mut h = vec![("range".to_string(), format!("bytes={offset}-"))];
    if let Some(v) = validator {
        h.push(("if-range".to_string(), v.to_string()));
    }
    h
}

fn header_str(h: &HeaderMap, name: reqwest::header::HeaderName) -> Option<String> {
    h.get(name)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// A strong `ETag`, else `Last-Modified`: what `If-Range` may carry
/// (RFC 9110 §13.1.5 forbids weak tags there).
fn validator(h: &HeaderMap) -> Option<String> {
    header_str(h, ETAG)
        .filter(|e| !e.starts_with("W/"))
        .or_else(|| header_str(h, LAST_MODIFIED))
}

fn accepts_ranges(h: &HeaderMap, status: StatusCode) -> bool {
    status == StatusCode::PARTIAL_CONTENT
        || header_str(h, ACCEPT_RANGES).is_some_and(|v| v.eq_ignore_ascii_case("bytes"))
}

/// Size of the whole file: `Content-Length` of a 200, the `/total` of a 206.
fn full_length(h: &HeaderMap, status: StatusCode) -> Option<u64> {
    if status == StatusCode::PARTIAL_CONTENT {
        let range = header_str(h, CONTENT_RANGE)?;
        return range.rsplit_once('/')?.1.trim().parse().ok();
    }
    header_str(h, CONTENT_LENGTH)?.parse().ok()
}

/// First byte of `Content-Range: bytes <start>-<end>/<total>`.
fn content_range_start(h: &HeaderMap) -> Option<u64> {
    let range = header_str(h, CONTENT_RANGE)?;
    let rest = range.strip_prefix("bytes ")?;
    rest.split_once('-')?.0.trim().parse().ok()
}

/// Deletes leftover unfinished files in `dir` (a download cut short by the app
/// being killed) that nobody wrote to for `min_age`. Other files, such as a
/// browser's `.part` files on desktop, are left alone.
pub fn sweep_stale_parts(dir: &Path, min_age: Duration) -> usize {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    let old = |e: &std::fs::DirEntry| {
        let modified = e.metadata().and_then(|m| m.modified());
        // A time in the future (changed clock) is no age.
        min_age.is_zero() || modified.is_ok_and(|t| t.elapsed().is_ok_and(|age| age >= min_age))
    };
    entries
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().ends_with(PART_SUFFIX))
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .filter(old)
        .filter(|e| std::fs::remove_file(e.path()).is_ok())
        .count()
}

/// Creates `name` in `dir`, or `name (1)`, `name (2)`, ... if it exists, each
/// followed by `suffix`.
async fn create_unique(
    dir: &Path,
    name: &str,
    suffix: &str,
) -> Result<(PathBuf, tokio::fs::File), String> {
    let (stem, ext) = split_ext(name);
    for n in 0..1000 {
        let path = match n {
            0 => dir.join(format!("{name}{suffix}")),
            n => dir.join(format!("{stem} ({n}){ext}{suffix}")),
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

/// Downloads in this process, by id: Cancel flags of running ones and the
/// restart of failed ones (Retry, while the signed link is still in memory).
pub mod registry {
    use std::collections::{HashMap, VecDeque};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, LazyLock, Mutex};

    use super::Cancel;

    /// Starts the same download again (as a new id).
    pub type RetryFn = Arc<dyn Fn() + Send + Sync>;

    /// Failed downloads kept for Retry; older ones lose the button's effect.
    pub const MAX_FAILED: usize = 16;

    #[derive(Default)]
    struct Registry {
        running: HashMap<u64, (Cancel, RetryFn)>,
        failed: VecDeque<(u64, RetryFn)>,
    }

    static NEXT_ID: AtomicU64 = AtomicU64::new(1);
    static REGISTRY: LazyLock<Mutex<Registry>> = LazyLock::new(Mutex::default);

    fn with<T>(f: impl FnOnce(&mut Registry) -> T) -> T {
        let mut guard = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
        f(&mut guard)
    }

    /// A new running download.
    pub fn register(retry: RetryFn) -> (u64, Cancel) {
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let cancel = Cancel::default();
        with(|r| r.running.insert(id, (cancel.clone(), retry)));
        (id, cancel)
    }

    /// Cancels a running download; false if it is not running.
    pub fn cancel(id: u64) -> bool {
        with(|r| r.running.get(&id).map(|(c, _)| c.cancel()).is_some())
    }

    /// Cancels every running download (Android stopping the service).
    #[cfg(target_os = "android")]
    pub fn cancel_all() -> usize {
        with(|r| {
            r.running.values().for_each(|(c, _)| c.cancel());
            r.running.len()
        })
    }

    /// The download ended well or was cancelled.
    pub fn finished(id: u64) {
        with(|r| r.running.remove(&id));
    }

    /// The download failed: keep its restart (if `retryable`).
    pub fn failed(id: u64, retryable: bool) {
        with(|r| {
            if let Some((_, retry)) = r.running.remove(&id) {
                if retryable {
                    r.failed.push_back((id, retry));
                    while r.failed.len() > MAX_FAILED {
                        r.failed.pop_front();
                    }
                }
            }
        })
    }

    /// Starts a failed download again; false if it is unknown or forgotten.
    pub fn retry(id: u64) -> bool {
        let retry = with(|r| {
            let i = r.failed.iter().position(|(f, _)| *f == id)?;
            r.failed.remove(i).map(|(_, retry)| retry)
        });
        match retry {
            Some(retry) => {
                retry();
                true
            }
            None => false,
        }
    }

    /// Drops the restart of a failed download the user dismissed.
    #[cfg(not(target_os = "android"))]
    pub fn forget(id: u64) {
        with(|r| r.failed.retain(|(f, _)| *f != id));
    }

    #[cfg(test)]
    pub fn is_running(id: u64) -> bool {
        with(|r| r.running.contains_key(&id))
    }
}

/// Android: staging in the cache, `MediaDownloadService` notifications, and the
/// JNI entry points for its Cancel and Retry buttons.
#[cfg(target_os = "android")]
pub mod android {
    use std::path::PathBuf;
    use std::sync::Arc;

    use jni::objects::{JClass, JString};
    use jni::sys::{jboolean, jint, JNI_FALSE, JNI_TRUE};
    use jni::JNIEnv;
    use tauri::{AppHandle, Manager, Runtime};

    use super::{registry, save_with, Event, Options, Retry, SaveError};
    use crate::android_bridge::call_activity;
    use crate::proxy::AppState;

    /// Folder in the app's cache that holds files until Android publishes them.
    pub const STAGING_DIR: &str = "media-downloads";

    fn notify<R: Runtime>(app: &AppHandle<R>, method: &'static str, args: Vec<String>) {
        if let Err(e) = call_activity(app, method, args) {
            log::warn!("MainActivity.{method}: {e}");
        }
    }

    /// Registers and runs a download in the background.
    pub fn start<R: Runtime>(app: AppHandle<R>, state: AppState, url: url::Url) {
        let retry: registry::RetryFn = {
            let (app, state, url) = (app.clone(), state.clone(), url.clone());
            Arc::new(move || start(app.clone(), state.clone(), url.clone()))
        };
        let (id, cancel) = registry::register(retry);
        tauri::async_runtime::spawn(run(app, state, url, id, cancel));
    }

    async fn run<R: Runtime>(
        app: AppHandle<R>,
        state: AppState,
        url: url::Url,
        id: u64,
        cancel: super::Cancel,
    ) {
        let sid = id.to_string();
        notify(&app, "downloadStarted", vec![sid.clone()]);
        let dir = match app.path().app_cache_dir() {
            Ok(cache) => cache.join(STAGING_DIR),
            Err(e) => {
                log::warn!("media download: no cache folder: {e}");
                registry::failed(id, false);
                let args = vec![sid, String::new(), "No storage".into(), "false".into()];
                notify(&app, "downloadFailed", args);
                return;
            }
        };
        let mut name = String::new();
        let mut on_event = |event: Event| match event {
            Event::Named(n) => {
                name = n.clone();
                notify(&app, "downloadNamed", vec![sid.clone(), n]);
            }
            Event::Progress(p) => {
                let total = p.total.map(|t| t.to_string()).unwrap_or_default();
                let speed = p.bytes_per_sec.map(|s| s.to_string()).unwrap_or_default();
                let args = vec![sid.clone(), p.downloaded.to_string(), total, speed];
                notify(&app, "downloadProgress", args);
            }
        };
        let opts = Options {
            cancel,
            retry: Retry::default(),
            stall_after: super::STALL_AFTER,
            on_event: &mut on_event,
        };
        let result = save_with(&state, &url, &dir, opts).await;
        match result {
            Ok(saved) => {
                registry::finished(id);
                let path: PathBuf = saved.path;
                let args = vec![
                    sid,
                    path.to_string_lossy().into_owned(),
                    saved.content_type.unwrap_or_default(),
                ];
                notify(&app, "downloadFinished", args);
            }
            Err(SaveError::Cancelled) => {
                registry::finished(id);
                notify(&app, "downloadCancelled", vec![sid]);
            }
            Err(e) => {
                log::warn!("media download failed: {e}");
                let retryable = e.retryable();
                registry::failed(id, retryable);
                let args = vec![sid, name, e.reason(), retryable.to_string()];
                notify(&app, "downloadFailed", args);
            }
        }
    }

    /// Deletes `.part` leftovers of a previous run.
    pub fn sweep<R: Runtime>(app: &AppHandle<R>) {
        if let Ok(cache) = app.path().app_cache_dir() {
            let n = super::sweep_stale_parts(&cache.join(STAGING_DIR), std::time::Duration::ZERO);
            if n > 0 {
                log::info!("removed {n} unfinished download(s)");
            }
        }
    }

    fn id_of(env: &mut JNIEnv, id: &JString) -> Option<u64> {
        let s: String = env.get_string(id).ok()?.into();
        s.parse().ok()
    }

    /// `MediaDownloadNative.cancel(id)`: the notification's Cancel button.
    #[no_mangle]
    pub extern "system" fn Java_com_workfort_app_MediaDownloadNative_cancel(
        mut env: JNIEnv,
        _class: JClass,
        id: JString,
    ) -> jboolean {
        match id_of(&mut env, &id) {
            Some(id) if registry::cancel(id) => JNI_TRUE,
            _ => JNI_FALSE,
        }
    }

    /// `MediaDownloadNative.retry(id)`: the failure notification's Retry button.
    #[no_mangle]
    pub extern "system" fn Java_com_workfort_app_MediaDownloadNative_retry(
        mut env: JNIEnv,
        _class: JClass,
        id: JString,
    ) -> jboolean {
        match id_of(&mut env, &id) {
            Some(id) if registry::retry(id) => JNI_TRUE,
            _ => JNI_FALSE,
        }
    }

    /// `MediaDownloadNative.cancelAll()`: Android timed the service out.
    #[no_mangle]
    pub extern "system" fn Java_com_workfort_app_MediaDownloadNative_cancelAll(
        _env: JNIEnv,
        _class: JClass,
    ) -> jint {
        registry::cancel_all() as jint
    }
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

    #[test]
    fn throttle_limits_progress_events() {
        let mut t = Throttle::new(PROGRESS_INTERVAL);
        let t0 = Instant::now();
        let p = |d| Progress {
            downloaded: d,
            total: Some(1000),
            bytes_per_sec: None,
        };
        assert!(t.should_emit(p(0), t0), "the first event always goes out");
        // Within the interval: nothing, whatever moved.
        assert!(!t.should_emit(p(500), t0 + Duration::from_millis(100)));
        // After it, but the same percent: nothing.
        assert!(!t.should_emit(p(5), t0 + Duration::from_millis(600)));
        assert!(t.should_emit(p(10), t0 + Duration::from_millis(600)));
        assert!(!t.should_emit(p(900), t0 + Duration::from_millis(900)));
        assert!(t.should_emit(p(900), t0 + Duration::from_millis(1100)));

        let mut t = Throttle::new(PROGRESS_INTERVAL);
        let u = |d| Progress {
            downloaded: d,
            total: None,
            bytes_per_sec: None,
        };
        assert!(t.should_emit(u(1), t0));
        assert!(!t.should_emit(u(1), t0 + Duration::from_secs(1)));
        assert!(t.should_emit(u(2), t0 + Duration::from_secs(1)));
    }

    #[test]
    fn throttle_refreshes_within_a_percent_of_a_large_file() {
        let mut t = Throttle::new(PROGRESS_INTERVAL);
        let t0 = Instant::now();
        let p = |d| Progress {
            downloaded: d,
            total: Some(10_000_000),
            bytes_per_sec: None,
        };
        assert!(t.should_emit(p(1), t0));
        assert!(!t.should_emit(p(2), t0 + Duration::from_millis(1900)));
        assert!(!t.should_emit(p(1), t0 + REFRESH_INTERVAL), "nothing moved");
        assert!(t.should_emit(p(2), t0 + REFRESH_INTERVAL));
    }

    #[test]
    fn speed_is_unknown_until_a_sample_is_complete() {
        let mut s = SpeedMeter::default();
        let t0 = Instant::now();
        assert_eq!(s.bytes_per_sec(), None);
        s.record(64_000, t0);
        assert_eq!(s.bytes_per_sec(), None, "the first chunk starts the clock");
        s.record(128_000, t0 + Duration::from_millis(100));
        assert_eq!(s.bytes_per_sec(), None);
        // 1 MB in 500 ms, however it was split into chunks.
        s.record(1_064_000, t0 + Duration::from_millis(500));
        assert_eq!(s.bytes_per_sec(), Some(2_000_000));
    }

    #[test]
    fn speed_is_smoothed_and_follows_a_lasting_change() {
        let mut s = SpeedMeter::default();
        let t0 = Instant::now();
        let mut bytes = 0;
        s.record(bytes, t0);
        for i in 1..=10 {
            bytes += 1_000_000;
            s.record(bytes, t0 + Duration::from_secs(i));
        }
        assert_eq!(s.bytes_per_sec(), Some(1_000_000));
        // One burst of 10 MB/s moves it only part of the way.
        bytes += 10_000_000;
        s.record(bytes, t0 + Duration::from_secs(11));
        let burst = s.bytes_per_sec().unwrap();
        assert!((1_000_001..5_000_000).contains(&burst), "{burst}");
        // A lasting change wins.
        for i in 12..=40 {
            bytes += 4_000_000;
            s.record(bytes, t0 + Duration::from_secs(i));
        }
        let settled = s.bytes_per_sec().unwrap();
        assert!((3_990_000..=4_010_000).contains(&settled), "{settled}");
    }

    #[test]
    fn speed_restarts_after_a_reset_and_hides_zero() {
        let mut s = SpeedMeter::default();
        let t0 = Instant::now();
        let at = |secs| t0 + Duration::from_secs(secs);
        assert!(!s.reset(), "nothing was known");
        s.record(0, t0);
        s.record(8_000_000, at(1));
        assert!(s.reset());
        assert_eq!(s.bytes_per_sec(), None);
        // Resumed a minute later: neither the pause nor the bytes from
        // before it (or a restart from byte 0) count.
        s.record(100, at(61));
        assert_eq!(s.bytes_per_sec(), None);
        s.record(1_000_100, at(62));
        assert_eq!(s.bytes_per_sec(), Some(1_000_000));

        let mut s = SpeedMeter::default();
        s.record(5, t0);
        s.record(5, at(1));
        assert_eq!(s.bytes_per_sec(), None, "0 B/s is not a speed");
    }

    #[test]
    fn percent_is_bounded() {
        let p = |d, t| Progress {
            downloaded: d,
            total: t,
            bytes_per_sec: None,
        };
        assert_eq!(p(0, Some(10)).percent(), Some(0));
        assert_eq!(p(142, Some(424)).percent(), Some(33));
        assert_eq!(p(20, Some(10)).percent(), Some(100));
        assert_eq!(p(5, Some(0)).percent(), None);
        assert_eq!(p(5, None).percent(), None);
    }

    #[test]
    fn retry_backoff_doubles_up_to_the_cap() {
        let r = Retry::default();
        let ms = |n| r.delay(n).as_millis();
        assert_eq!(
            [ms(1), ms(2), ms(3), ms(4), ms(5)],
            [500, 1000, 2000, 4000, 8000]
        );
        assert_eq!(ms(6), 8000);
        assert_eq!(ms(100), 8000);
    }

    #[test]
    fn errors_have_short_reasons_and_know_whether_to_retry() {
        let refused = |s: u16| SaveError::Refused(StatusCode::from_u16(s).unwrap());
        assert_eq!(refused(403).reason(), "Link expired");
        assert_eq!(refused(410).reason(), "Link expired");
        assert_eq!(refused(404).reason(), "File not found");
        assert_eq!(refused(429).reason(), "Server error 429");
        for s in [401, 403, 404, 410, 416] {
            assert!(!refused(s).retryable(), "{s}");
        }
        assert!(refused(429).retryable());
        assert!(SaveError::Failed("reset".into()).retryable());
        assert!(!SaveError::Cancelled.retryable());
        let full = SaveError::Storage("no space left on device".into());
        assert_eq!(full.reason(), "Could not save the file");
        assert!(full.retryable());
        assert!(refused(429).to_string().contains("429"));
    }

    #[test]
    fn resume_headers_and_validators() {
        use reqwest::header::HeaderValue;
        assert_eq!(
            range_headers(42, Some("\"e1\"")),
            vec![
                ("range".to_string(), "bytes=42-".to_string()),
                ("if-range".to_string(), "\"e1\"".to_string())
            ]
        );
        assert_eq!(range_headers(7, None).len(), 1);

        let mut h = HeaderMap::new();
        h.insert(ETAG, HeaderValue::from_static("W/\"weak\""));
        assert_eq!(validator(&h), None, "weak tags are not allowed in If-Range");
        h.insert(
            LAST_MODIFIED,
            HeaderValue::from_static("Wed, 21 Oct 2026 07:28:00 GMT"),
        );
        assert_eq!(
            validator(&h).as_deref(),
            Some("Wed, 21 Oct 2026 07:28:00 GMT")
        );
        h.insert(ETAG, HeaderValue::from_static("\"strong\""));
        assert_eq!(validator(&h).as_deref(), Some("\"strong\""));

        assert!(!accepts_ranges(&h, StatusCode::OK));
        h.insert(ACCEPT_RANGES, HeaderValue::from_static("bytes"));
        assert!(accepts_ranges(&h, StatusCode::OK));

        h.insert(CONTENT_LENGTH, HeaderValue::from_static("100"));
        assert_eq!(full_length(&h, StatusCode::OK), Some(100));
        h.insert(CONTENT_RANGE, HeaderValue::from_static("bytes 40-99/100"));
        assert_eq!(full_length(&h, StatusCode::PARTIAL_CONTENT), Some(100));
        assert_eq!(content_range_start(&h), Some(40));
        h.insert(CONTENT_RANGE, HeaderValue::from_static("bytes 40-99/*"));
        assert_eq!(full_length(&h, StatusCode::PARTIAL_CONTENT), None);
    }

    #[test]
    fn only_our_stale_parts_are_swept() {
        let dir = tempfile::tempdir().unwrap();
        let old = std::time::SystemTime::now() - Duration::from_secs(7200);
        let write = |name: &str, time| {
            let file = std::fs::File::create(dir.path().join(name)).unwrap();
            file.set_modified(time).unwrap();
        };
        write(&format!("a.apk{PART_SUFFIX}"), old);
        write(&format!("b (1).png{PART_SUFFIX}"), old);
        write(
            &format!("now.png{PART_SUFFIX}"),
            std::time::SystemTime::now(),
        );
        // A browser's unfinished file, and finished ones.
        for name in [
            "movie.mkv.part",
            "x.crdownload",
            "keep.png",
            "workfort.part",
        ] {
            write(name, old);
        }
        std::fs::create_dir(dir.path().join(format!("dir{PART_SUFFIX}"))).unwrap();
        let hour = Duration::from_secs(3600);
        assert_eq!(sweep_stale_parts(dir.path(), hour), 2);
        let mut left: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        left.sort();
        let mut expected = vec![
            format!("dir{PART_SUFFIX}"),
            "keep.png".into(),
            "movie.mkv.part".into(),
            format!("now.png{PART_SUFFIX}"),
            "workfort.part".into(),
            "x.crdownload".into(),
        ];
        expected.sort();
        assert_eq!(left, expected);
        assert_eq!(sweep_stale_parts(dir.path(), Duration::ZERO), 1);
        assert_eq!(sweep_stale_parts(&dir.path().join("missing"), hour), 0);
    }

    #[tokio::test]
    async fn numbered_part_files_keep_the_suffix() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["a.ogg", "a (1).ogg"] {
            let (path, _) = create_unique(dir.path(), "a.ogg", PART_SUFFIX)
                .await
                .unwrap();
            assert_eq!(path, dir.path().join(format!("{name}{PART_SUFFIX}")));
        }
    }

    #[test]
    fn registry_cancels_and_retries() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        let restarts = Arc::new(AtomicUsize::new(0));
        let r = restarts.clone();
        let (id, cancel) = registry::register(Arc::new(move || {
            r.fetch_add(1, Ordering::SeqCst);
        }));
        assert!(registry::is_running(id));
        assert!(!registry::retry(id), "a running download is not retried");
        assert!(registry::cancel(id));
        assert!(cancel.is_cancelled());

        registry::failed(id, true);
        assert!(!registry::is_running(id));
        assert!(!registry::cancel(id));
        assert!(registry::retry(id));
        assert_eq!(restarts.load(Ordering::SeqCst), 1);
        assert!(!registry::retry(id), "each failure retries once");

        let (id, _) = registry::register(Arc::new(|| {}));
        registry::failed(id, false);
        assert!(!registry::retry(id), "expired links are not retried");

        let (id, _) = registry::register(Arc::new(|| {}));
        registry::finished(id);
        assert!(!registry::retry(id));

        let (id, _) = registry::register(Arc::new(|| {}));
        registry::failed(id, true);
        registry::forget(id);
        assert!(!registry::retry(id), "dismissed");
    }

    #[tokio::test]
    async fn cancel_wakes_waiters() {
        let c = Cancel::default();
        let c2 = c.clone();
        let waiter = tokio::spawn(async move { c2.cancelled().await });
        tokio::task::yield_now().await;
        c.cancel();
        tokio::time::timeout(Duration::from_secs(2), waiter)
            .await
            .unwrap()
            .unwrap();
        // Already cancelled: resolves at once.
        c.cancelled().await;
    }
}
