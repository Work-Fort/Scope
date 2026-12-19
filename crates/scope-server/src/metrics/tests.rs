use super::*;

fn args(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| s.to_string()).collect()
}

#[test]
fn metrics_listener_is_disabled_by_default() {
    assert_eq!(metrics_listen_addr(args(&[]), None), None);
    assert_eq!(metrics_listen_addr(args(&["--other"]), None), None);
    assert_eq!(metrics_listen_addr(args(&[]), Some("  ".into())), None);
}

#[test]
fn metrics_listen_addr_from_env_or_flag() {
    assert_eq!(
        metrics_listen_addr(args(&[]), Some("127.0.0.1:9190".into())).as_deref(),
        Some("127.0.0.1:9190")
    );
    assert_eq!(
        metrics_listen_addr(args(&["--metrics-listen-addr", "127.0.0.1:9191"]), None).as_deref(),
        Some("127.0.0.1:9191")
    );
    // The flag wins over the environment.
    assert_eq!(
        metrics_listen_addr(
            args(&["--metrics-listen-addr=127.0.0.1:9192"]),
            Some("127.0.0.1:9190".into())
        )
        .as_deref(),
        Some("127.0.0.1:9192")
    );
}

#[test]
fn renders_every_family_in_prometheus_text_format() {
    let m = Arc::new(Metrics::default());
    m.set_store_up(true);
    m.record_proxy(StatusCode::OK, false);
    m.record_proxy(StatusCode::SWITCHING_PROTOCOLS, false);
    m.record_proxy(StatusCode::FOUND, false);
    m.record_proxy(StatusCode::NOT_FOUND, false);
    m.record_proxy(StatusCode::INTERNAL_SERVER_ERROR, false);
    m.record_proxy(StatusCode::BAD_GATEWAY, true);
    let guard = m.shell_ws_connection();
    let _second = m.shell_ws_connection();
    drop(guard);

    let text = m.render(7);
    for line in [
        "# TYPE scope_server_build_info gauge",
        &format!("scope_server_build_info{{version=\"{VERSION}\"}} 1"),
        "# TYPE scope_server_store_up gauge",
        "scope_server_store_up 1",
        "# TYPE scope_server_shell_ws_connections gauge",
        "scope_server_shell_ws_connections 1",
        "# TYPE scope_server_proxy_requests_total counter",
        "scope_server_proxy_requests_total{status_class=\"2xx\"} 2",
        "scope_server_proxy_requests_total{status_class=\"3xx\"} 1",
        "scope_server_proxy_requests_total{status_class=\"4xx\"} 1",
        "scope_server_proxy_requests_total{status_class=\"5xx\"} 1",
        "scope_server_proxy_requests_total{status_class=\"error\"} 1",
        "# TYPE scope_server_discovery_errors_total counter",
        "scope_server_discovery_errors_total 7",
    ] {
        assert!(
            text.lines().any(|l| l == line),
            "missing {line:?} in\n{text}"
        );
    }
    // Every sample line is `name[{labels}] value`, every family has HELP + TYPE.
    for l in text.lines().filter(|l| !l.starts_with('#')) {
        let (name, value) = l.rsplit_once(' ').unwrap();
        assert!(name.starts_with("scope_server_"), "{l}");
        value.parse::<f64>().unwrap();
    }
    assert_eq!(text.matches("# HELP ").count(), 5);
    assert_eq!(text.matches("# TYPE ").count(), 5);
}
