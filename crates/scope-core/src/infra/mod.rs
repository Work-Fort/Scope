// infrastructure adapters
pub mod discovery;
pub mod oidc;
pub mod postgres;
pub mod proxy;
pub mod sqlite;
pub mod tls;
pub mod wire;

/// An error with its causes: reqwest's and hyper's own messages only name the
/// category, not whether DNS, TLS or the connection failed.
pub(crate) fn error_chain(e: &dyn std::error::Error) -> String {
    let mut out = e.to_string();
    let mut source = e.source();
    while let Some(cause) = source {
        out.push_str(&format!(": {cause}"));
        source = cause.source();
    }
    out
}

#[cfg(test)]
mod owner_tests;
