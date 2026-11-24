-- HomeLab Control Plane — alert acknowledge tracking (PostgreSQL dialect)
--  - alerts.acknowledged_at / alerts.acknowledged_by: who acknowledged an alert (P2.5)

ALTER TABLE alerts ADD COLUMN acknowledged_at TIMESTAMPTZ;

ALTER TABLE alerts ADD COLUMN acknowledged_by INTEGER;
