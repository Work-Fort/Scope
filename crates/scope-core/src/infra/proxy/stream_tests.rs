use super::*;
use axum::{
    body::Body,
    extract::Request,
    http::StatusCode,
    routing::{get, post},
    Router,
};
use bytes::Bytes;
use futures_util::stream;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::time::Instant;

const IDLE: Duration = Duration::from_millis(400);
const RESPONSE: Duration = Duration::from_millis(800);
const UPLOAD_RESPONSE: Duration = Duration::from_millis(2400);

fn handler() -> ProxyHandler {
    ProxyHandler::with_stream_timeouts(StreamTimeouts {
        connect: Duration::from_secs(2),
        idle: IDLE,
        response: RESPONSE,
        upload_response: UPLOAD_RESPONSE,
    })
}

async fn serve(app: Router) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{addr}")
}

async fn upload(
    proxy: &ProxyHandler,
    base: &str,
    body: Upload,
) -> Result<StreamedResponse, StreamError> {
    proxy
        .forward_upload(base, "POST", "/up", None, &[], body, None)
        .await
}

/// Counts what it receives and answers with the number of bytes.
fn counting() -> Router {
    Router::new().route(
        "/up",
        post(|req: Request| async move {
            let mut body = req.into_body().into_data_stream();
            let mut n = 0;
            while let Some(Ok(chunk)) = body.next().await {
                n += chunk.len();
            }
            n.to_string()
        }),
    )
}

fn chunks(
    count: u32,
    every: Duration,
) -> impl futures_util::Stream<Item = Result<Bytes, std::io::Error>> + Send {
    stream::iter(0..count).then(move |_| async move {
        tokio::time::sleep(every).await;
        Ok(Bytes::from_static(&[1; 1000]))
    })
}

#[tokio::test]
async fn steady_slow_upload_outlasts_the_idle_limit() {
    let base = serve(counting()).await;
    let started = Instant::now();
    let resp = upload(&handler(), &base, Upload::new(chunks(20, IDLE / 4)))
        .await
        .unwrap();
    assert!(started.elapsed() > IDLE * 4, "{:?}", started.elapsed());
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(resp.bytes().await.unwrap(), b"20000");
}

/// On a paused clock, which moves only from one timer to the next while nothing
/// else runs, so time lost on a busy host doesn't count.
#[tokio::test(start_paused = true)]
async fn stalled_upload_fails() {
    let base = serve(counting()).await;
    let body = chunks(3, Duration::from_millis(10)).chain(stream::pending());
    let started = Instant::now();
    let err = upload(&handler(), &base, Upload::new(body))
        .await
        .err()
        .unwrap();
    assert!(matches!(err, StreamError::Timeout("upload stalled")));
    assert_eq!(err.status(), StatusCode::GATEWAY_TIMEOUT);
    let elapsed = started.elapsed();
    assert!(elapsed >= IDLE && elapsed < UPLOAD_RESPONSE, "{elapsed:?}");
}

#[tokio::test]
async fn backend_that_stops_reading_fails_the_upload() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        let _open = listener.accept().await.unwrap();
        std::future::pending::<()>().await;
    });
    let body = stream::repeat_with(|| Ok::<_, std::io::Error>(Bytes::from_static(&[0; 64 * 1024])));
    let err = upload(&handler(), &base, Upload::new(body))
        .await
        .err()
        .unwrap();
    assert!(matches!(err, StreamError::Timeout("upload stalled")));
}

#[tokio::test]
async fn upload_may_be_answered_after_the_limit_for_other_requests() {
    let app = Router::new().route(
        "/up",
        post(|req: Request| async move {
            let body = axum::body::to_bytes(req.into_body(), 1 << 20).await;
            tokio::time::sleep(RESPONSE * 3 / 2).await;
            body.unwrap().len().to_string()
        }),
    );
    let base = serve(app).await;
    let started = Instant::now();
    let resp = upload(&handler(), &base, Upload::new(chunks(2, Duration::ZERO)))
        .await
        .unwrap();
    assert!(started.elapsed() > RESPONSE);
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(resp.bytes().await.unwrap(), b"2000");
}

/// On a paused clock, like [`stalled_upload_fails`].
#[tokio::test(start_paused = true)]
async fn get_without_an_answer_fails_at_the_shorter_limit() {
    let app = Router::new().route("/hang", get(std::future::pending::<()>));
    let base = serve(app).await;
    let started = Instant::now();
    let err = handler()
        .forward_stream(&base, "GET", "/hang", None, &[], None, None)
        .await
        .err()
        .unwrap();
    let elapsed = started.elapsed();
    assert!(matches!(err, StreamError::Timeout(m) if m.contains("response")));
    assert_eq!(err.status(), StatusCode::GATEWAY_TIMEOUT);
    assert!(
        elapsed >= RESPONSE && elapsed < UPLOAD_RESPONSE,
        "{elapsed:?}"
    );
}

#[test]
fn default_limits() {
    let t = StreamTimeouts::default();
    assert_eq!(t.connect, Duration::from_secs(10));
    assert_eq!(t.idle, Duration::from_secs(90));
    assert_eq!(t.response, Duration::from_secs(120));
    assert_eq!(t.upload_response, Duration::from_secs(15 * 60));
}

#[tokio::test]
async fn response_wait_is_limited_once_the_body_is_sent() {
    let app = Router::new().route(
        "/up",
        post(|req: Request| async move {
            let _ = axum::body::to_bytes(req.into_body(), 1 << 20).await;
            std::future::pending::<()>().await;
        }),
    );
    let base = serve(app).await;
    let started = Instant::now();
    let err = upload(&handler(), &base, Upload::new(chunks(2, Duration::ZERO)))
        .await
        .err()
        .unwrap();
    assert!(matches!(err, StreamError::Timeout(m) if m.contains("response")));
    assert_eq!(err.status(), StatusCode::GATEWAY_TIMEOUT);
    assert!(started.elapsed() >= UPLOAD_RESPONSE);
}

/// A body of `total` bytes that counts how much of it was taken.
fn counted_body(
    total: u64,
    taken: Arc<AtomicU64>,
) -> impl futures_util::Stream<Item = Result<Bytes, std::io::Error>> + Send {
    stream::iter(0..total / 65536).map(move |_| {
        taken.fetch_add(65536, Ordering::SeqCst);
        Ok(Bytes::from_static(&[0; 65536]))
    })
}

const BIG: u64 = 64 * 1024 * 1024;

/// Waits until the rest of the client's body was read and discarded.
async fn assert_drained(taken: &AtomicU64) {
    for _ in 0..500 {
        if taken.load(Ordering::SeqCst) == BIG {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("drained only {} of {BIG}", taken.load(Ordering::SeqCst));
}

/// The backend refuses without reading the body and closes at once, so the
/// kernel answers further data with a reset. Repeated, since losing the response
/// would be a race.
///
/// Not on Windows: there, a reset throws away a response that has arrived but
/// not been read yet, so no client can be sure to see it. Real servers (Go's
/// net/http, nginx) close gently after an early answer; see the desktop app's
/// `early_413_reaches_a_page_that_is_still_sending`.
#[tokio::test(flavor = "multi_thread")]
#[cfg_attr(windows, ignore = "Windows discards unread data on a reset")]
async fn early_413_survives_a_backend_that_closes() {
    let app = Router::new().route(
        "/up",
        post(|| async { (StatusCode::PAYLOAD_TOO_LARGE, "limit is 500 MiB") }),
    );
    let base = serve(app).await;
    let proxy = handler();
    for i in 0..300 {
        let taken = Arc::new(AtomicU64::new(0));
        let resp = upload(&proxy, &base, Upload::new(counted_body(BIG, taken.clone())))
            .await
            .unwrap_or_else(|e| panic!("run {i}: {e}"));
        assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);
        let body = resp.bytes().await;
        assert_eq!(
            body.unwrap_or_else(|e| panic!("run {i}: {e}")),
            b"limit is 500 MiB"
        );
        if i < 3 {
            assert_drained(&taken).await;
        }
    }
}

/// The backend refuses but neither reads on nor closes.
#[tokio::test]
async fn early_413_from_a_backend_that_keeps_the_connection_open() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        let mut buf = [0; 1024];
        let _ = sock.read(&mut buf).await.unwrap();
        sock.write_all(b"HTTP/1.1 413 Too Large\r\nContent-Length: 3\r\n\r\nbig")
            .await
            .unwrap();
        std::future::pending::<()>().await;
    });
    let taken = Arc::new(AtomicU64::new(0));
    let resp = upload(
        &handler(),
        &base,
        Upload::new(counted_body(BIG, taken.clone())),
    )
    .await
    .unwrap();
    assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(resp.bytes().await.unwrap(), b"big");
    assert_drained(&taken).await;
}

/// A backend may start a successful response before it has read everything.
#[tokio::test]
async fn early_success_does_not_stop_the_upload() {
    let app = Router::new().route(
        "/up",
        post(|req: Request| async move { Body::from_stream(req.into_body().into_data_stream()) }),
    );
    let base = serve(app).await;
    let resp = upload(
        &handler(),
        &base,
        Upload::new(chunks(10, Duration::from_millis(20))),
    )
    .await
    .unwrap();
    assert_eq!(resp.bytes().await.unwrap().len(), 10_000);
}
