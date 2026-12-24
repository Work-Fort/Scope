//! Long-lived event streams (a VM's log, say) through the proxy: a keepalive
//! holds them open past the idle limit, silence ends them.
//!
//! The limits are the real ones divided by [`SCALE`], so the tests keep the
//! proportions of the contract without its minutes.

use super::media_tests::{client, proxy_app, serve};
use axum::{
    body::Body,
    http::header::{CACHE_CONTROL, CONTENT_TYPE},
    routing::get,
    Router,
};
use futures_util::{stream, StreamExt};
use scope_core::infra::proxy::{ProxyHandler, StreamTimeouts};
use std::time::{Duration, Instant};

const SCALE: u32 = 60;
/// The longest pause `workfort.nexus.v1.VmLogEvent` streams may have.
const KEEPALIVE: Duration = Duration::from_secs(15);
const STREAM: &str = "/forts/default/api/writersroom/v1/logs";

fn idle() -> Duration {
    StreamTimeouts::default().idle / SCALE
}

fn scaled_proxy() -> ProxyHandler {
    let real = StreamTimeouts::default();
    ProxyHandler::with_stream_timeouts(StreamTimeouts {
        connect: real.connect,
        idle: idle(),
        response: real.response / SCALE,
        upload_response: real.upload_response / SCALE,
    })
}

/// A log stream: one event, `keepalives` comments, then a last event and the
/// end, or silence when `ends` is false.
async fn log_backend(keepalives: usize, ends: bool) -> String {
    let app = Router::new().route(
        "/v1/logs",
        get(move || async move {
            let first = stream::once(async { "data: first\n\n" });
            let comments = stream::iter(0..keepalives).then(|_| async {
                tokio::time::sleep(KEEPALIVE / SCALE).await;
                ": keepalive\n\n"
            });
            let rest = if ends {
                stream::once(async { "data: last\n\n" }).boxed()
            } else {
                stream::pending().boxed()
            };
            let body = first.chain(comments).chain(rest);
            (
                [
                    (CONTENT_TYPE, "text/event-stream"),
                    (CACHE_CONTROL, "no-cache"),
                ],
                Body::from_stream(body.map(Ok::<_, std::io::Error>)),
            )
        }),
    );
    serve(app).await
}

#[tokio::test]
async fn a_keepalive_holds_an_event_stream_open_past_the_idle_limit() {
    // Twice the idle limit without a single event.
    let keepalives = (2 * idle().as_millis() / (KEEPALIVE / SCALE).as_millis()) as usize;
    let proxy = proxy_app(&log_backend(keepalives, true).await, scaled_proxy()).await;

    let started = Instant::now();
    let resp = client()
        .get(format!("{proxy}{STREAM}"))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 200);
    assert_eq!(resp.headers()["content-type"], "text/event-stream");
    let mut body = resp.bytes_stream();
    // Events are passed on as they come, not collected until the end.
    let first = body.next().await.unwrap().unwrap();
    assert!(first.starts_with(b"data: first\n\n"));
    assert!(started.elapsed() < idle(), "{:?}", started.elapsed());

    let mut text = String::from_utf8(first.to_vec()).unwrap();
    while let Some(chunk) = body.next().await {
        text.push_str(std::str::from_utf8(&chunk.expect("stream was cut")).unwrap());
    }
    assert!(started.elapsed() > idle(), "{:?}", started.elapsed());
    assert_eq!(text.matches(": keepalive\n\n").count(), keepalives);
    assert!(text.ends_with("data: last\n\n"), "{text}");
}

#[tokio::test]
async fn a_silent_event_stream_is_closed_at_the_idle_limit() {
    let proxy = proxy_app(&log_backend(0, false).await, scaled_proxy()).await;
    let resp = client()
        .get(format!("{proxy}{STREAM}"))
        .send()
        .await
        .unwrap();
    let mut body = resp.bytes_stream();
    assert_eq!(&body.next().await.unwrap().unwrap()[..], b"data: first\n\n");

    let silent_since = Instant::now();
    let end = tokio::time::timeout(idle() * 4, body.next())
        .await
        .expect("the stream stayed open");
    // Cut, not ended cleanly: the viewer can tell it has to reconnect.
    assert!(matches!(end, Some(Err(_))), "{end:?}");
    let waited = silent_since.elapsed();
    assert!(waited > idle() * 3 / 4, "closed after {waited:?}");
}
