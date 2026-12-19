CREATE TABLE IF NOT EXISTS notification_cursors (
    fort_name TEXT NOT NULL,
    service TEXT NOT NULL,
    last_notification_id INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (fort_name, service)
);
