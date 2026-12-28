ALTER TABLE notifications ADD COLUMN IF NOT EXISTS source_id BIGINT;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS source_channel TEXT;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS source_channel_uuid TEXT;
CREATE INDEX IF NOT EXISTS idx_notifications_source
    ON notifications (service, source_channel, source_id);
CREATE INDEX IF NOT EXISTS idx_notifications_source_uuid
    ON notifications (service, source_channel_uuid, source_id);
