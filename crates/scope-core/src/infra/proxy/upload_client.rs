//! HTTP client for streamed uploads.
//!
//! A server that refuses a large upload answers and closes the connection while
//! the body is still being sent. hyper reports the failed write and drops the
//! response that had already arrived, so now and then a 413 would turn into a
//! 502. reqwest gives no access to its sockets, hence this client: it ignores
//! write errors and lets the read side tell what happened, which is the response
//! if there is one and a closed connection otherwise.
//!
//! It does not follow redirects (the body cannot be sent twice) and ignores
//! `HTTP_PROXY`. Connections are not reused, as an upload cannot be retried when
//! a pooled connection turns out to be dead.

use std::future::Future;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use hyper::rt::{Read, ReadBufCursor, Write};
use hyper::Uri;
use hyper_rustls::{HttpsConnector, HttpsConnectorBuilder};
use hyper_util::client::legacy::connect::{Connected, Connection, HttpConnector};
use hyper_util::client::legacy::Client;
use hyper_util::rt::{TokioExecutor, TokioIo};
use tokio::net::TcpStream;
use tower_service::Service;

pub(super) type UploadClient = Client<HttpsConnector<UploadConnector>, reqwest::Body>;

pub(super) fn build(connect_timeout: Duration, tls: rustls::ClientConfig) -> UploadClient {
    let mut tcp = HttpConnector::new();
    tcp.enforce_http(false);
    tcp.set_nodelay(true);
    tcp.set_connect_timeout(Some(connect_timeout));
    let https = HttpsConnectorBuilder::new()
        .with_tls_config(tls)
        .https_or_http()
        .enable_http1()
        .wrap_connector(UploadConnector(tcp));
    Client::builder(TokioExecutor::new())
        .pool_max_idle_per_host(0)
        .build(https)
}

#[derive(Clone)]
pub(super) struct UploadConnector(HttpConnector);

impl Service<Uri> for UploadConnector {
    type Response = UploadIo<TokioIo<TcpStream>>;
    type Error = <HttpConnector as Service<Uri>>::Error;
    type Future = Pin<Box<dyn Future<Output = Result<Self::Response, Self::Error>> + Send>>;

    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        self.0.poll_ready(cx)
    }

    fn call(&mut self, uri: Uri) -> Self::Future {
        let connecting = self.0.call(uri);
        Box::pin(async move {
            Ok(UploadIo {
                io: connecting.await?,
                write_failed: false,
            })
        })
    }
}

/// A connection whose write errors are left for the read side to report.
pub(super) struct UploadIo<T> {
    io: T,
    write_failed: bool,
}

impl<T> UploadIo<T> {
    /// Turns a failed write into success (the data is thrown away).
    fn absorb<V>(
        &mut self,
        result: Poll<std::io::Result<V>>,
        discarded: V,
    ) -> Poll<std::io::Result<V>> {
        match result {
            Poll::Ready(Err(e)) => {
                log::debug!("upload connection closed while sending: {e}");
                self.write_failed = true;
                Poll::Ready(Ok(discarded))
            }
            other => other,
        }
    }
}

impl<T: Read + Unpin> Read for UploadIo<T> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: ReadBufCursor<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_read(cx, buf)
    }
}

impl<T: Write + Unpin> Write for UploadIo<T> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        if self.write_failed {
            return Poll::Ready(Ok(buf.len()));
        }
        let result = Pin::new(&mut self.io).poll_write(cx, buf);
        self.absorb(result, buf.len())
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        if self.write_failed {
            return Poll::Ready(Ok(()));
        }
        let result = Pin::new(&mut self.io).poll_flush(cx);
        self.absorb(result, ())
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_shutdown(cx)
    }
}

impl<T: Connection> Connection for UploadIo<T> {
    fn connected(&self) -> Connected {
        self.io.connected()
    }
}
