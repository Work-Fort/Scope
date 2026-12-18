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
/// sent the whole body, and returns the response: the head as received and the
/// body without chunked framing. Fails with what arrived so far when the
/// response stalls, the connection breaks, or the response is cut short.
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
    loop {
        if let Some(resp) = complete_response(&out) {
            return resp;
        }
        let mut buf = [0u8; 4096];
        let shown = || String::from_utf8_lossy(&out).into_owned();
        let n = match tokio::time::timeout(Duration::from_secs(10), sock.read(&mut buf)).await {
            Err(_) => panic!("response stalled after {:?}", shown()),
            Ok(Err(e)) => panic!("connection broke ({e}) after {:?}", shown()),
            Ok(Ok(n)) => n,
        };
        if n == 0 {
            // Without a length, the body ends with the connection.
            return match head_end(&out) {
                Some(end) if body_framing(&out[..end]).is_none() => shown(),
                _ => panic!("connection closed after {:?}", shown()),
            };
        }
        out.extend_from_slice(&buf[..n]);
    }
}

fn head_end(raw: &[u8]) -> Option<usize> {
    raw.windows(4).position(|w| w == b"\r\n\r\n").map(|i| i + 4)
}

enum Framing {
    Length(usize),
    Chunked,
}

/// How the body after `head` ends; `None` if it ends with the connection.
fn body_framing(head: &[u8]) -> Option<Framing> {
    let head = String::from_utf8_lossy(head).to_ascii_lowercase();
    let status: u16 = head.split(' ').nth(1)?.parse().ok()?;
    if status == 204 || status == 304 || (100..200).contains(&status) {
        return Some(Framing::Length(0));
    }
    for line in head.lines() {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        match (name.trim(), value.trim()) {
            ("transfer-encoding", v) if v.ends_with("chunked") => return Some(Framing::Chunked),
            ("content-length", v) => return v.parse().ok().map(Framing::Length),
            _ => {}
        }
    }
    None
}

/// The response in `raw` with a decoded body, once all of it has arrived.
fn complete_response(raw: &[u8]) -> Option<String> {
    let end = head_end(raw)?;
    let (head, mut rest) = raw.split_at(end);
    let body = match body_framing(head)? {
        Framing::Length(n) => rest.get(..n)?.to_vec(),
        Framing::Chunked => {
            let mut body = Vec::new();
            loop {
                let line = rest.windows(2).position(|w| w == b"\r\n")?;
                let size = std::str::from_utf8(&rest[..line]).ok()?;
                let size = size.split(';').next()?.trim();
                let size = usize::from_str_radix(size, 16)
                    .unwrap_or_else(|_| panic!("bad chunk size {size:?}"));
                rest = &rest[line + 2..];
                if size == 0 {
                    // No trailers are expected: just the final line break.
                    rest.get(..2)?;
                    break body;
                }
                body.extend_from_slice(rest.get(..size)?);
                rest = rest.get(size + 2..)?;
            }
        }
    };
    let mut out = String::from_utf8_lossy(head).into_owned();
    out.push_str(&String::from_utf8_lossy(&body));
    Some(out)
}
