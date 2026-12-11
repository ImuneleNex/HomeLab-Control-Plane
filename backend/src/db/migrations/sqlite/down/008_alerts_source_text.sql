-- Down (SQLite): restore alerts.source_id to INTEGER affinity.
-- Numeric-looking values convert back to integers via column affinity.
-- Non-numeric values (docker container ids) cannot be represented in an
-- INTEGER-affinity column and are kept as TEXT by SQLite's dynamic typing,
-- so no data is lost on rollback.

CREATE TABLE alerts_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id INTEGER REFERENCES alert_rules(id) ON DELETE SET NULL,
  source_type TEXT NOT NULL DEFAULT '',
  source_id INTEGER,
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
SELECT id, rule_id, source_type, source_id, message, severity, status, first_occurred_at, last_occurred_at, resolved_at, occurrence_count, data, created_at, updated_at, acknowledged_at, acknowledged_by FROM alerts;
DROP TABLE alerts;
ALTER TABLE alerts_new RENAME TO alerts;
CREATE INDEX IF NOT EXISTS idx_alerts_status ON alerts(status);
CREATE INDEX IF NOT EXISTS idx_alerts_last ON alerts(last_occurred_at);
CREATE INDEX IF NOT EXISTS idx_alerts_rule_source ON alerts(rule_id, source_type, source_id, id);
