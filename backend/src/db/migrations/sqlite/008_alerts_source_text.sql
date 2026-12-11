-- HomeLab Control Plane — alerts.source_id → TEXT (SQLite dialect)
-- fk:off — the alerts table rebuild must run with foreign key checks disabled
-- (notifications.alert_id references it; see migrations.ts).
--
-- alerts.source_id is polymorphic: device / managed_host sources carry numeric
-- ids, but docker container sources carry 64-char hex ids. In an INTEGER
-- column the JS-side Number('a1b2…') coercion produced NaN → NULL, which
-- broke per-container alert dedupe (a duplicate alert + notification on every
-- evaluation cycle). Align the column type with events.source_id (TEXT).

CREATE TABLE alerts_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id INTEGER REFERENCES alert_rules(id) ON DELETE SET NULL,
  source_type TEXT NOT NULL DEFAULT '',
  source_id TEXT,
  message TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'warning',
  status TEXT NOT NULL DEFAULT 'open',
  first_occurred_at TEXT NOT NULL,
  last_occurred_at TEXT NOT NULL,
  resolved_at TEXT,
  occurrence_count INTEGER NOT NULL DEFAULT 1,
  data TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  acknowledged_at TEXT,
  acknowledged_by INTEGER
);
INSERT INTO alerts_new (id, rule_id, source_type, source_id, message, severity, status, first_occurred_at, last_occurred_at, resolved_at, occurrence_count, data, created_at, updated_at, acknowledged_at, acknowledged_by)
SELECT id, rule_id, source_type, CAST(source_id AS TEXT), message, severity, status, first_occurred_at, last_occurred_at, resolved_at, occurrence_count, data, created_at, updated_at, acknowledged_at, acknowledged_by FROM alerts;
DROP TABLE alerts;
ALTER TABLE alerts_new RENAME TO alerts;
-- Recreate the indexes dropped with the old table (001/006/007).
CREATE INDEX IF NOT EXISTS idx_alerts_status ON alerts(status);
CREATE INDEX IF NOT EXISTS idx_alerts_last ON alerts(last_occurred_at);
CREATE INDEX IF NOT EXISTS idx_alerts_rule_source ON alerts(rule_id, source_type, source_id, id);
