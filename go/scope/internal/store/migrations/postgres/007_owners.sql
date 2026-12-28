ALTER TABLE notifications ADD COLUMN IF NOT EXISTS user_id TEXT NOT NULL DEFAULT '';
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS fort TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_notifications_owner
    ON notifications (user_id, fort, id);
CREATE INDEX IF NOT EXISTS idx_notifications_owner_unread
    ON notifications (user_id, fort, read, urgency);
ALTER TABLE preferences ADD COLUMN IF NOT EXISTS user_id TEXT NOT NULL DEFAULT '';
ALTER TABLE preferences ADD COLUMN IF NOT EXISTS fort TEXT NOT NULL DEFAULT '';
CREATE UNIQUE INDEX IF NOT EXISTS idx_preferences_owner
    ON preferences (user_id, fort, service);
ALTER TABLE preferences DROP CONSTRAINT IF EXISTS preferences_pkey;
ALTER TABLE notification_cursors ADD COLUMN IF NOT EXISTS user_id TEXT NOT NULL DEFAULT '';
CREATE UNIQUE INDEX IF NOT EXISTS idx_notification_cursors_owner
    ON notification_cursors (user_id, fort_name, service);
ALTER TABLE notification_cursors DROP CONSTRAINT IF EXISTS notification_cursors_pkey;
