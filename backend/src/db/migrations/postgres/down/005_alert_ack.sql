-- Rollback 005_alert_ack.sql (PostgreSQL dialect)

ALTER TABLE alerts DROP COLUMN acknowledged_by;

ALTER TABLE alerts DROP COLUMN acknowledged_at;
