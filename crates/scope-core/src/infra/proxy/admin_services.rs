//! Pylon's service-admin API (`/api/admin/services`, Pylon `v0.13.0`) as
//! reached through Scope at `/forts/{fort}/api/admin/services...`.
//!
//! Both `scope-server` (BFF) and the Tauri app (direct OIDC) proxy these routes
//! to the fort's Pylon with the user's bearer; this module decides which
//! requests are allowed and maps them to the Pylon path.

/// Longest service reference accepted in a path segment.
pub const MAX_SERVICE_REF_LEN: usize = 128;

/// True for a service reference in `/api/admin/services/{ref}`: Pylon's
/// record id (`svc_<hex>`, `static-0`) or a service slug (`my-app`), i.e.
/// `^[A-Za-z0-9][A-Za-z0-9_-]*$`, at most [`MAX_SERVICE_REF_LEN`] bytes. The
/// check runs on the raw, still percent-encoded segment, so it rules out path
/// traversal (`..`, `%2e%2e`) and encoded separators (`%2f`).
pub fn is_service_ref(segment: &str) -> bool {
    let bytes = segment.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= MAX_SERVICE_REF_LEN
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'-' || *b == b'_')
}

/// Maps a request on `/forts/{fort}/api/admin{rest}` to its Pylon path, or
/// `None` when the method/path pair is not part of the admin services API or
/// the service reference is invalid.
///
/// | Method            | `rest`                 | Pylon path                    |
/// |-------------------|------------------------|-------------------------------|
/// | GET, POST         | `/services`            | `/api/admin/services`         |
/// | POST              | `/services/probe`      | `/api/admin/services/probe`   |
/// | GET, PUT, DELETE  | `/services/{ref}`      | `/api/admin/services/{ref}`   |
pub fn pylon_admin_services_path(method: &str, rest: &str) -> Option<String> {
    let rest = rest
        .strip_suffix('/')
        .filter(|r| !r.is_empty())
        .unwrap_or(rest);
    let method = method.to_ascii_uppercase();
    if rest == "/services" {
        return matches!(method.as_str(), "GET" | "POST").then(|| "/api/admin/services".into());
    }
    let name = rest.strip_prefix("/services/")?;
    if name == "probe" {
        return (method == "POST").then(|| "/api/admin/services/probe".into());
    }
    (is_service_ref(name) && matches!(method.as_str(), "GET" | "PUT" | "DELETE"))
        .then(|| format!("/api/admin/services/{name}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn service_refs() {
        for ok in [
            "a",
            "0",
            "my-app",
            "svc_0123456789abcdef",
            "static-0",
            "App",
            &"a".repeat(128),
        ] {
            assert!(is_service_ref(ok), "{ok}");
        }
        for bad in [
            "",
            "-app",
            "_app",
            "a.b",
            "..",
            "a/b",
            "%2e%2e",
            "a b",
            "é",
            &"a".repeat(129),
        ] {
            assert!(!is_service_ref(bad), "{bad}");
        }
    }

    #[test]
    fn maps_allowed_routes() {
        let p = pylon_admin_services_path;
        assert_eq!(
            p("GET", "/services").as_deref(),
            Some("/api/admin/services")
        );
        assert_eq!(
            p("POST", "/services/").as_deref(),
            Some("/api/admin/services")
        );
        assert_eq!(
            p("post", "/services/probe").as_deref(),
            Some("/api/admin/services/probe")
        );
        for m in ["GET", "PUT", "DELETE"] {
            assert_eq!(
                p(m, "/services/svc_0a1b").as_deref(),
                Some("/api/admin/services/svc_0a1b")
            );
        }
    }

    #[test]
    fn refuses_everything_else() {
        let p = pylon_admin_services_path;
        assert_eq!(p("DELETE", "/services"), None);
        assert_eq!(p("GET", "/services/probe"), None);
        assert_eq!(p("POST", "/services/my-app"), None);
        assert_eq!(p("GET", "/services/../theme"), None);
        assert_eq!(p("GET", "/services/a/b"), None);
        assert_eq!(p("GET", "/services/%2e%2e"), None);
        assert_eq!(p("GET", "/users"), None);
        assert_eq!(p("GET", "/"), None);
    }
}
