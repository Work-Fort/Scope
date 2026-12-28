CREATE TABLE IF NOT EXISTS oidc_sessions (
    fort_name TEXT PRIMARY KEY,
    server_url TEXT NOT NULL,
    issuer_url TEXT NOT NULL,
    client_id TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    session_token TEXT,
    expires_at TEXT,
    identity_json TEXT,
    last_notification_id INTEGER NOT NULL DEFAULT 0
);
