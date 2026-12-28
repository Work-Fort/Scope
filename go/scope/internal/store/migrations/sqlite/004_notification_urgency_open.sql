CREATE TABLE notifications_next (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    service TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT,
    urgency TEXT NOT NULL,
    route TEXT,
    read INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    source_id INTEGER,
    source_channel TEXT,
    source_channel_uuid TEXT
);
INSERT INTO notifications_next
    (id, service, title, body, urgency, route, read, created_at, source_id, source_channel, source_channel_uuid)
    SELECT id, service, title, body, urgency, route, read, created_at, source_id, source_channel, source_channel_uuid
    FROM notifications;
DELETE FROM sqlite_sequence WHERE name = 'notifications_next';
INSERT INTO sqlite_sequence (name, seq)
    SELECT 'notifications_next', seq FROM sqlite_sequence WHERE name = 'notifications';
DROP TABLE notifications;
ALTER TABLE notifications_next RENAME TO notifications;
CREATE INDEX idx_notifications_unread
    ON notifications (read, created_at DESC);
