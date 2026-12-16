//! Streaming pieces of the HTTP proxy: request bodies with an idle timer that
//! upload progress resets, and response bodies with a per-chunk idle timeout.

use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};
use std::time::Duration;

use bytes::Bytes;
use futures_util::stream::BoxStream;
use futures_util::{Stream, StreamExt, TryStreamExt};
use http_body_util::BodyExt;
use reqwest::header::HeaderMap;
use reqwest::StatusCode;
use tokio::sync::{mpsc, Notify};
use tokio::time::Instant;

use super::upload_client::UploadClient;

/// Time limits for streamed requests. There is no total limit, so long playback
/// and slow uploads are not cut off.
#[derive(Debug, Clone, Copy)]
pub struct StreamTimeouts {
    /// Longest wait for a connection to the backend.
    pub connect: Duration,
    /// Longest pause without progress: while uploading, no part of the body
    /// moved on to the backend; while downloading, no chunk arrived from it.
    pub idle: Duration,
    /// Longest wait for the response to a request without a streamed body.
    pub response: Duration,
    /// Longest wait for the response once a streamed body is completely sent.
    /// Sharkfin answers only after it has copied the whole file to its storage,
    /// which takes minutes for a large one.
    pub upload_response: Duration,
}

impl Default for StreamTimeouts {
    fn default() -> Self {
        Self {
            connect: Duration::from_secs(10),
            idle: Duration::from_secs(90),
            response: Duration::from_secs(120),
            upload_response: Duration::from_secs(15 * 60),
        }
    }
}

/// Why a streamed request got no response from the backend.
#[derive(Debug, thiserror::Error)]
pub enum StreamError {
    #[error("{0}")]
    Timeout(&'static str),
    #[error("{0}")]
    Failed(String),
}

impl StreamError {
    /// HTTP status to answer the client with.
    pub fn status(&self) -> StatusCode {
        match self {
            Self::Timeout(_) => StatusCode::GATEWAY_TIMEOUT,
            Self::Failed(_) => StatusCode::BAD_GATEWAY,
        }
    }
}

const NO_RESPONSE: &str = "timed out waiting for the backend's response";

type BoxError = Box<dyn std::error::Error + Send + Sync>;

/// Give up on discarding a rejected body when the client pauses this long.
const DRAIN_IDLE: Duration = Duration::from_secs(30);

#[derive(PartialEq, Clone, Copy)]
enum Mode {
    /// Chunks flow to the backend.
    Sending,
    /// The backend already refused the request: send nothing more, but keep the
    /// connection until its response has been read.
    Held,
    /// The response is done: fail the body so the connection closes.
    Aborted,
}

struct UploadState {
    last_progress: Instant,
    finished: bool,
    mode: Mode,
    waker: Option<Waker>,
}

struct Shared {
    state: Mutex<UploadState>,
    rejected: Notify,
}

impl Shared {
    fn deadline(&self, t: &StreamTimeouts) -> (Instant, &'static str) {
        let s = self.state.lock().unwrap();
        if s.finished {
            (s.last_progress + t.upload_response, NO_RESPONSE)
        } else {
            (s.last_progress + t.idle, "upload stalled")
        }
    }

    fn set_mode(&self, mode: Mode) {
        let waker = {
            let mut s = self.state.lock().unwrap();
            s.mode = mode;
            s.waker.take()
        };
        if let Some(w) = waker {
            w.wake();
        }
    }
}

/// A request body streamed from the client to the backend, sent once and never
/// replayed.
///
/// When the backend answers early (a 413, say) or the request fails, the rest
/// of the client's body is read and thrown away. Browsers send the whole body
/// before they look at the response, and closing the connection on them would
/// show up as a network error instead of the status.
pub struct Upload {
    feed: Feed,
    shared: Arc<Shared>,
}

impl Upload {
    /// Wraps the client's body. There is no size cap: the backend enforces its
    /// own limit.
    pub fn new<S, E>(stream: S) -> Self
    where
        S: Stream<Item = Result<Bytes, E>> + Send + 'static,
        E: Into<BoxError> + Send + 'static,
    {
        let (tx, rx) = mpsc::channel(1);
        let shared = Arc::new(Shared {
            state: Mutex::new(UploadState {
                last_progress: Instant::now(),
                finished: false,
                mode: Mode::Sending,
                waker: None,
            }),
            rejected: Notify::new(),
        });
        let pump_shared = shared.clone();
        tokio::spawn(async move {
            let mut stream = stream.boxed();
            let ended = tokio::select! {
                ended = pump(&mut stream, tx) => ended,
                _ = pump_shared.rejected.notified() => false,
            };
            if !ended {
                drain(stream).await;
            }
        });
        Self {
            feed: Feed {
                rx,
                shared: shared.clone(),
            },
            shared,
        }
    }

    /// Sends the request this is the body of.
    pub(super) async fn send(
        self,
        client: &UploadClient,
        req: reqwest::RequestBuilder,
        timeouts: &StreamTimeouts,
    ) -> Result<StreamedResponse, StreamError> {
        let req = req
            .body(reqwest::Body::wrap_stream(self.feed))
            .build()
            .and_then(http::Request::<reqwest::Body>::try_from)
            .map_err(failed)?;
        let send = client.request(req);
        tokio::pin!(send);
        let resp = loop {
            let (deadline, _) = self.shared.deadline(timeouts);
            tokio::select! {
                biased;
                res = &mut send => break res.map_err(|e| StreamError::Failed(describe(&e)))?,
                _ = tokio::time::sleep_until(deadline) => {
                    // Every chunk sent moves the deadline on.
                    let (deadline, reason) = self.shared.deadline(timeouts);
                    if deadline <= Instant::now() {
                        return Err(StreamError::Timeout(reason));
                    }
                }
            }
        };
        let (parts, body) = resp.into_parts();
        // Refused: stop sending, but let the response be read first.
        let held = (parts.status.is_client_error() || parts.status.is_server_error()).then(|| {
            self.shared.set_mode(Mode::Held);
            self.shared.rejected.notify_one();
            HeldUpload(self.shared)
        });
        let body = body
            .into_data_stream()
            .map_err(|e| std::io::Error::other(describe(&e)));
        Ok(StreamedResponse::new(
            parts.status,
            parts.headers,
            body.boxed(),
            held,
            timeouts.idle,
        ))
    }
}

/// Moves the client's body into the channel. Returns whether the body ended
/// (so nothing is left to discard).
async fn pump<E: Into<BoxError>>(
    stream: &mut BoxStream<'static, Result<Bytes, E>>,
    tx: mpsc::Sender<Result<Bytes, BoxError>>,
) -> bool {
    while let Some(item) = stream.next().await {
        match item {
            Ok(chunk) => {
                if tx.send(Ok(chunk)).await.is_err() {
                    return false;
                }
            }
            Err(e) => {
                let _ = tx.send(Err(e.into())).await;
                return true;
            }
        }
    }
    true
}

async fn drain<S, E>(mut stream: S)
where
    S: Stream<Item = Result<Bytes, E>> + Unpin,
{
    while let Ok(Some(Ok(_))) = tokio::time::timeout(DRAIN_IDLE, stream.next()).await {}
}

/// Reads and discards a request body that is answered without being used, so
/// the client sees the answer rather than a connection reset.
pub fn discard_body<S, E>(stream: S)
where
    S: Stream<Item = Result<Bytes, E>> + Send + 'static,
    E: Send + 'static,
{
    tokio::spawn(drain(stream.boxed()));
}

/// The stream the HTTP client reads the body from.
struct Feed {
    rx: mpsc::Receiver<Result<Bytes, BoxError>>,
    shared: Arc<Shared>,
}

impl Stream for Feed {
    type Item = Result<Bytes, BoxError>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        {
            let mut s = self.shared.state.lock().unwrap();
            match s.mode {
                Mode::Sending => {}
                Mode::Held => {
                    s.waker = Some(cx.waker().clone());
                    return Poll::Pending;
                }
                Mode::Aborted => return Poll::Ready(Some(Err("upload abandoned".into()))),
            }
            s.waker = Some(cx.waker().clone());
        }
        let item = std::task::ready!(self.rx.poll_recv(cx));
        self.shared.state.lock().unwrap().last_progress = Instant::now();
        Poll::Ready(item)
    }
}

impl Drop for Feed {
    fn drop(&mut self) {
        // Dropped once hyper has taken the last byte.
        let mut s = self.shared.state.lock().unwrap();
        s.finished = true;
        s.last_progress = Instant::now();
    }
}

/// Sends a request without a streamed body, within the time limits.
pub(super) async fn send_buffered(
    req: reqwest::RequestBuilder,
    timeouts: &StreamTimeouts,
) -> Result<StreamedResponse, StreamError> {
    let mut resp = tokio::time::timeout(timeouts.response, req.send())
        .await
        .map_err(|_| StreamError::Timeout(NO_RESPONSE))?
        .map_err(failed)?;
    let (status, headers) = (resp.status(), std::mem::take(resp.headers_mut()));
    let body = resp
        .bytes_stream()
        .map_err(|e| std::io::Error::other(e.without_url()));
    Ok(StreamedResponse::new(
        status,
        headers,
        body.boxed(),
        None,
        timeouts.idle,
    ))
}

/// Never includes the URL: its query can carry signatures and file names.
fn failed(e: reqwest::Error) -> StreamError {
    StreamError::Failed(format!("proxy request failed: {}", e.without_url()))
}

/// An error with its causes; hyper's own messages only name the category.
fn describe(e: &dyn std::error::Error) -> String {
    let mut out = format!("proxy request failed: {e}");
    let mut source = e.source();
    while let Some(cause) = source {
        out.push_str(&format!(": {cause}"));
        source = cause.source();
    }
    out
}

/// Ends a held upload together with the response it was held for.
struct HeldUpload(Arc<Shared>);

impl Drop for HeldUpload {
    fn drop(&mut self) {
        self.0.set_mode(Mode::Aborted);
    }
}

/// A backend response whose body has not been read yet.
pub struct StreamedResponse {
    status: StatusCode,
    headers: HeaderMap,
    body: BoxStream<'static, Result<Bytes, std::io::Error>>,
}

impl StreamedResponse {
    fn new(
        status: StatusCode,
        headers: HeaderMap,
        body: BoxStream<'static, Result<Bytes, std::io::Error>>,
        held: Option<HeldUpload>,
        idle: Duration,
    ) -> Self {
        let body = futures_util::stream::unfold(Some((body, held)), move |state| async move {
            let (mut stream, held) = state?;
            match tokio::time::timeout(idle, stream.next()).await {
                Ok(Some(Ok(chunk))) => Some((Ok(chunk), Some((stream, held)))),
                Ok(Some(Err(e))) => Some((Err(e), None)),
                Ok(None) => None,
                Err(_) => Some((
                    Err(std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        "backend response stalled",
                    )),
                    None,
                )),
            }
        })
        .boxed();
        Self {
            status,
            headers,
            body,
        }
    }

    pub fn status(&self) -> StatusCode {
        self.status
    }

    pub fn headers(&self) -> &HeaderMap {
        &self.headers
    }

    pub fn bytes_stream(self) -> BoxStream<'static, Result<Bytes, std::io::Error>> {
        self.body
    }

    /// Buffers the whole body. Only for small responses.
    pub async fn bytes(mut self) -> Result<Vec<u8>, std::io::Error> {
        let mut out = Vec::new();
        while let Some(chunk) = self.body.next().await {
            out.extend_from_slice(&chunk?);
        }
        Ok(out)
    }
}
