-- Rollback 005_alert_ack.sql (SQLite dialect)

ALTER TABLE alerts DROP COLUMN acknowledged_by;

ALTER TABLE alerts DROP COLUMN acknowledged_at;
