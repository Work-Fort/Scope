ALTER TABLE oidc_sessions ADD COLUMN IF NOT EXISTS pylon_url TEXT;
ALTER TABLE oidc_sessions ADD COLUMN IF NOT EXISTS oidc_token TEXT;
ALTER TABLE oidc_sessions ADD COLUMN IF NOT EXISTS oidc_refresh_token TEXT;
