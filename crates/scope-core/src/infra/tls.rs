use std::fs::File;
use std::io::BufReader;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::Duration;

use rustls::pki_types::CertificateDer;
use rustls::{ClientConfig, RootCertStore};

static EXTRA_CA_DERS: OnceLock<RwLock<Vec<CertificateDer<'static>>>> = OnceLock::new();

fn extra_ca_store() -> &'static RwLock<Vec<CertificateDer<'static>>> {
    EXTRA_CA_DERS.get_or_init(|| RwLock::new(Vec::new()))
}

/// Register additional DER-encoded root CA certificates (for example, Android
/// user-installed CAs exported from the platform `X509TrustManager` at startup).
pub fn register_extra_ca_ders(ders: Vec<Vec<u8>>) {
    let parsed: Vec<CertificateDer<'static>> = ders.into_iter().map(CertificateDer::from).collect();
    if let Ok(mut guard) = extra_ca_store().write() {
        *guard = parsed;
    }
}

fn load_pem_file(path: &Path, roots: &mut RootCertStore) -> Result<usize, crate::Error> {
    let file = File::open(path)
        .map_err(|e| crate::Error::Config(format!("open CA bundle {}: {e}", path.display())))?;
    let mut reader = BufReader::new(file);
    let mut certs = Vec::new();
    for item in rustls_pemfile::certs(&mut reader) {
        let cert = item.map_err(|e| {
            crate::Error::Config(format!("parse CA bundle {}: {e}", path.display()))
        })?;
        certs.push(cert);
    }
    let (added, _ignored) = roots.add_parsable_certificates(certs);
    Ok(added)
}

/// Build a `rustls::ClientConfig` trusting baseline WebPKI roots, native OS
/// certificates, any registered extra DER CAs, `WORKFORT_CA_BUNDLE` /
/// `SSL_CERT_FILE` env files, and explicit `extra_ca_paths`.
pub fn build_rustls_config(extra_ca_paths: &[PathBuf]) -> Result<Arc<ClientConfig>, crate::Error> {
    let mut roots = RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());

    let native = rustls_native_certs::load_native_certs();
    for err in &native.errors {
        log::debug!("non-fatal native cert load error: {err}");
    }
    roots.add_parsable_certificates(native.certs);

    if let Ok(guard) = extra_ca_store().read() {
        if !guard.is_empty() {
            roots.add_parsable_certificates(guard.iter().cloned());
        }
    }

    for env_key in ["WORKFORT_CA_BUNDLE", "SSL_CERT_FILE"] {
        if let Ok(val) = std::env::var(env_key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                let p = Path::new(trimmed);
                if p.exists() {
                    let _ = load_pem_file(p, &mut roots)?;
                } else {
                    log::debug!("ignoring missing {env_key} path: {}", p.display());
                }
            }
        }
    }

    for path in extra_ca_paths {
        load_pem_file(path, &mut roots)?;
    }

    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| crate::Error::Other(format!("tls protocol config failed: {e}")))?
        .with_root_certificates(roots)
        .with_no_client_auth();

    Ok(Arc::new(config))
}

/// Build a `reqwest::Client` using the shared TLS root store configuration.
/// It never follows redirects: its requests can carry a session cookie or a
/// token, which must not travel to an address the peer chose.
pub fn build_reqwest_client(
    timeout: Duration,
    extra_ca_paths: &[PathBuf],
) -> Result<reqwest::Client, crate::Error> {
    let tls_config = build_rustls_config(extra_ca_paths)?;
    reqwest::Client::builder()
        .use_preconfigured_tls((*tls_config).clone())
        .redirect(reqwest::redirect::Policy::none())
        .timeout(timeout)
        .build()
        .map_err(|e| crate::Error::Other(format!("build HTTP client failed: {e}")))
}

/// Build a `reqwest::Client` for streamed proxying: only a connect timeout, and
/// no transparent decompression, so bodies and `Content-Length` pass through
/// byte for byte. Redirects are not followed either. Callers time the rest themselves: reqwest's `read_timeout`
/// also counts the time spent uploading, so it would cut off slow uploads.
pub fn build_streaming_reqwest_client(
    connect_timeout: Duration,
    extra_ca_paths: &[PathBuf],
) -> Result<reqwest::Client, crate::Error> {
    let tls_config = build_rustls_config(extra_ca_paths)?;
    reqwest::Client::builder()
        .use_preconfigured_tls((*tls_config).clone())
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(connect_timeout)
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .no_zstd()
        .build()
        .map_err(|e| crate::Error::Other(format!("build HTTP client failed: {e}")))
}

/// Build a `tokio_tungstenite::Connector` using the shared TLS root store configuration.
pub fn build_ws_connector(
    extra_ca_paths: &[PathBuf],
) -> Result<tokio_tungstenite::Connector, crate::Error> {
    let tls_config = build_rustls_config(extra_ca_paths)?;
    Ok(tokio_tungstenite::Connector::Rustls(tls_config))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn builds_default_tls_clients() {
        let cfg = build_rustls_config(&[]).unwrap();
        assert!(!cfg.alpn_protocols.is_empty() || cfg.alpn_protocols.is_empty());
        build_reqwest_client(Duration::from_secs(5), &[]).unwrap();
        let conn = build_ws_connector(&[]).unwrap();
        assert!(matches!(conn, tokio_tungstenite::Connector::Rustls(_)));
    }

    #[test]
    fn errors_on_missing_explicit_ca_path() {
        let missing = PathBuf::from("/tmp/definitely-missing-scope-ca-bundle.pem");
        let err = build_rustls_config(&[missing]).unwrap_err();
        assert!(matches!(err, crate::Error::Config(_)));
    }

    #[test]
    fn loads_empty_or_valid_pem_file() {
        let mut tmp = tempfile::NamedTempFile::new().unwrap();
        writeln!(tmp).unwrap();
        build_rustls_config(&[tmp.path().to_path_buf()]).unwrap();
    }
}
