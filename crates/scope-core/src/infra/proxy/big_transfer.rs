//! Test helpers: transfers too large to buffer, generated and checked on the fly.
//! Included by the proxy tests of `scope-server` and the desktop app.

use axum::body::{Body, Bytes};
use axum::extract::Request;
use axum::response::Response;
use futures_util::{Stream, StreamExt};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub const BIG: u64 = 500 * 1024 * 1024;
/// Most data that may sit between sender and receiver: both proxy hops' buffers
/// and the kernel's socket buffers, far below the size of the file.
pub const MAX_IN_FLIGHT: u64 = 64 * 1024 * 1024;

const CHUNK: usize = 256 * 1024;
/// Prime, so that a lost, repeated or swapped chunk shifts the pattern.
const PERIOD: usize = 251;

fn pattern() -> Bytes {
    (0..CHUNK + 2 * PERIOD)
        .map(|i| (i % PERIOD) as u8)
        .collect::<Vec<_>>()
        .into()
}

/// [`BIG`] bytes of the pattern; counts what was produced.
pub fn big_body(
    sent: Arc<AtomicU64>,
) -> impl Stream<Item = Result<Bytes, std::io::Error>> + Send + 'static {
    let pattern = pattern();
    futures_util::stream::iter((0..BIG).step_by(CHUNK)).map(move |offset| {
        let len = CHUNK.min((BIG - offset) as usize);
        let start = offset as usize % PERIOD;
        sent.fetch_add(len as u64, Ordering::SeqCst);
        Ok(pattern.slice(start..start + len))
    })
}

/// Reads a [`big_body`], checks every byte and returns the length and the most
/// data that was in flight. Pauses now and then, so a proxy that buffers instead
/// of slowing the sender down is caught.
pub async fn check_big_body<E: std::fmt::Debug>(
    mut body: impl Stream<Item = Result<Bytes, E>> + Unpin,
    sent: &AtomicU64,
) -> (u64, u64) {
    let pattern = pattern();
    let (mut received, mut in_flight, mut n) = (0u64, 0u64, 0u32);
    while let Some(chunk) = body.next().await {
        let chunk = chunk.unwrap();
        for part in chunk.chunks(CHUNK) {
            let start = received as usize % PERIOD;
            assert!(part == &pattern[start..start + part.len()], "at {received}");
            received += part.len() as u64;
        }
        in_flight = in_flight.max(sent.load(Ordering::SeqCst).saturating_sub(received));
        n += 1;
        if n % 512 == 0 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
    (received, in_flight)
}

/// Stub download handler: a [`big_body`] with its length.
pub fn big_response(sent: Arc<AtomicU64>) -> Response {
    Response::builder()
        .header("content-length", BIG)
        .body(Body::from_stream(big_body(sent)))
        .unwrap()
}

/// Stub upload handler: answers `{length} {most in flight}`.
pub async fn check_upload(req: Request, sent: Arc<AtomicU64>) -> String {
    let (len, in_flight) = check_big_body(req.into_body().into_data_stream(), &sent).await;
    format!("{len} {in_flight}")
}

/// POSTs `len` bytes like a browser that looks at the response only after it has
/// sent the whole body, and returns the raw response.
pub async fn post_then_read(addr: &str, path: &str, headers: &str, len: u64) -> String {
    let mut sock = tokio::net::TcpStream::connect(addr).await.unwrap();
    sock.write_all(
        format!("POST {path} HTTP/1.1\r\nHost: {addr}\r\nContent-Length: {len}\r\n{headers}\r\n")
            .as_bytes(),
    )
    .await
    .unwrap();
    let chunk = vec![0u8; CHUNK];
    let mut left = len;
    while left > 0 {
        let n = left.min(CHUNK as u64);
        sock.write_all(&chunk[..n as usize])
            .await
            .unwrap_or_else(|e| panic!("reset with {left} bytes left: {e}"));
        left -= n;
    }
    let mut out = Vec::new();
    let mut buf = [0u8; 4096];
    while !String::from_utf8_lossy(&out).contains("END") {
        let n = tokio::time::timeout(Duration::from_secs(10), sock.read(&mut buf))
            .await
            .expect("no response")
            .expect("connection reset before the response");
        if n == 0 {
            break;
        }
        out.extend_from_slice(&buf[..n]);
    }
    String::from_utf8(out).unwrap()
}
