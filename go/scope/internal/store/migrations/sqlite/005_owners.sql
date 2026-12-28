ALTER TABLE notifications ADD COLUMN user_id TEXT NOT NULL DEFAULT '';
ALTER TABLE notifications ADD COLUMN fort TEXT NOT NULL DEFAULT '';
CREATE INDEX idx_notifications_owner
    ON notifications (user_id, fort, id);
CREATE INDEX idx_notifications_owner_unread
    ON notifications (user_id, fort, read, urgency);
CREATE TABLE preferences_next (
    user_id TEXT NOT NULL DEFAULT '',
    fort TEXT NOT NULL DEFAULT '',
    service TEXT NOT NULL,
    level TEXT NOT NULL DEFAULT 'allow_urgent'
        CHECK (level IN ('mute', 'passive_only', 'allow_urgent')),
    PRIMARY KEY (user_id, fort, service)
);
INSERT INTO preferences_next (service, level) SELECT service, level FROM preferences;
DROP TABLE preferences;
ALTER TABLE preferences_next RENAME TO preferences;
CREATE TABLE notification_cursors_next (
    user_id TEXT NOT NULL DEFAULT '',
    fort_name TEXT NOT NULL,
    service TEXT NOT NULL,
    last_notification_id INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, fort_name, service)
);
INSERT INTO notification_cursors_next (fort_name, service, last_notification_id)
    SELECT fort_name, service, last_notification_id FROM notification_cursors;
DROP TABLE notification_cursors;
ALTER TABLE notification_cursors_next RENAME TO notification_cursors;
