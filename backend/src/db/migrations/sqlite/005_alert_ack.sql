-- HomeLab Control Plane — alert acknowledge tracking (SQLite dialect)
--  - alerts.acknowledged_at / alerts.acknowledged_by: who acknowledged an alert (P2.5)

ALTER TABLE alerts ADD COLUMN acknowledged_at TEXT;

ALTER TABLE alerts ADD COLUMN acknowledged_by INTEGER;
