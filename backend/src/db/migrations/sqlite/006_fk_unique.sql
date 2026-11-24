-- HomeLab Control Plane — foreign keys, unique device IP, token index (SQLite) (P2.18)
-- fk:off — adding FKs to existing SQLite tables requires table rebuilds, which
-- must run with foreign key checks disabled (see migrations.ts).
--  - devices: UNIQUE(ip) after an id-based dedupe pass
--  - topology_nodes.device_id -> devices(id) ON DELETE SET NULL (a node survives
--    device deletion as an unlinked manual node — matches P2.8)
--  - topology_edges.source/target_node_id -> topology_nodes(id) ON DELETE CASCADE
--  - metrics / storage_disks / storage_filesystems.host_id -> managed_hosts(id) ON DELETE CASCADE
--  - alerts.rule_id -> alert_rules(id) ON DELETE SET NULL (source_id stays
--    polymorphic — no single table to reference)
--  - notifications.alert_id/channel_id -> alerts / notification_channels ON DELETE CASCADE
--  - automation_runs.automation_id -> automations(id) ON DELETE CASCADE
--  - all *_created_by -> users(id) ON DELETE SET NULL
--  - refresh_tokens.token_hash lookup index

-- ================= cleanup (must pass once FK checks are re-enabled) =================

-- devices: keep the earliest device per IP so the UNIQUE index can be created.
DELETE FROM devices WHERE id NOT IN (SELECT MIN(id) FROM devices GROUP BY ip);

-- topology_nodes: dangling device_id -> NULL (keep the node, unlink it).
UPDATE topology_nodes SET device_id = NULL
WHERE device_id IS NOT NULL AND device_id NOT IN (SELECT id FROM devices);

-- Re-dedupe device-backed nodes (003 did this once; duplicates created since
-- then must not block the recreated partial unique index below).
DELETE FROM topology_nodes
WHERE device_id IS NOT NULL
  AND id NOT IN (SELECT MIN(id) FROM topology_nodes WHERE device_id IS NOT NULL GROUP BY device_id);

-- topology_edges: drop edges with missing endpoints (including edges that
-- pointed at the duplicate nodes removed just above).
DELETE FROM topology_edges
WHERE source_node_id NOT IN (SELECT id FROM topology_nodes)
   OR target_node_id NOT IN (SELECT id FROM topology_nodes);

-- Re-dedupe edges by normalized pair — same reasoning as the node dedupe.
DELETE FROM topology_edges WHERE id NOT IN (
  SELECT MIN(id) FROM topology_edges
  GROUP BY MIN(source_node_id, target_node_id), MAX(source_node_id, target_node_id)
);

-- metrics / storage: drop rows whose host is gone.
DELETE FROM metrics WHERE host_id NOT IN (SELECT id FROM managed_hosts);
DELETE FROM storage_disks WHERE host_id NOT IN (SELECT id FROM managed_hosts);
DELETE FROM storage_filesystems WHERE host_id NOT IN (SELECT id FROM managed_hosts);

-- alerts: dangling rule_id -> NULL.
UPDATE alerts SET rule_id = NULL
WHERE rule_id IS NOT NULL AND rule_id NOT IN (SELECT id FROM alert_rules);

-- notifications: drop rows whose alert or channel is gone.
DELETE FROM notifications
WHERE alert_id NOT IN (SELECT id FROM alerts)
   OR channel_id NOT IN (SELECT id FROM notification_channels);

-- automation_runs: drop runs whose automation is gone.
DELETE FROM automation_runs WHERE automation_id NOT IN (SELECT id FROM automations);

-- *_created_by: dangling user references -> NULL.
UPDATE devices SET created_by = NULL WHERE created_by IS NOT NULL AND created_by NOT IN (SELECT id FROM users);
UPDATE docker_hosts SET created_by = NULL WHERE created_by IS NOT NULL AND created_by NOT IN (SELECT id FROM users);
UPDATE managed_hosts SET created_by = NULL WHERE created_by IS NOT NULL AND created_by NOT IN (SELECT id FROM users);
UPDATE alert_rules SET created_by = NULL WHERE created_by IS NOT NULL AND created_by NOT IN (SELECT id FROM users);
UPDATE notification_channels SET created_by = NULL WHERE created_by IS NOT NULL AND created_by NOT IN (SELECT id FROM users);
UPDATE automations SET created_by = NULL WHERE created_by IS NOT NULL AND created_by NOT IN (SELECT id FROM users);
UPDATE discovery_runs SET created_by = NULL WHERE created_by IS NOT NULL AND created_by NOT IN (SELECT id FROM users);

-- ================= table rebuilds with FK constraints =================

CREATE TABLE devices_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL,
  mac TEXT NOT NULL DEFAULT '',
  hostname TEXT NOT NULL DEFAULT '',
  vendor TEXT NOT NULL DEFAULT '',
  device_type TEXT NOT NULL DEFAULT 'unknown',
  os TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'unknown',
  source TEXT NOT NULL DEFAULT 'discovered',
  notes TEXT NOT NULL DEFAULT '',
  is_managed INTEGER NOT NULL DEFAULT 0,
  is_monitored INTEGER NOT NULL DEFAULT 0,
  metadata TEXT NOT NULL DEFAULT '',
  first_seen_at TEXT,
  last_seen_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  model TEXT NOT NULL DEFAULT '',
  type_source TEXT NOT NULL DEFAULT 'unknown',
  type_confidence REAL NOT NULL DEFAULT 0,
  subnet TEXT NOT NULL DEFAULT ''
);
INSERT INTO devices_new (id, name, ip, mac, hostname, vendor, device_type, os, status, source, notes, is_managed, is_monitored, metadata, first_seen_at, last_seen_at, created_at, updated_at, created_by, model, type_source, type_confidence, subnet)
SELECT id, name, ip, mac, hostname, vendor, device_type, os, status, source, notes, is_managed, is_monitored, metadata, first_seen_at, last_seen_at, created_at, updated_at, created_by, model, type_source, type_confidence, subnet FROM devices;
DROP TABLE devices;
ALTER TABLE devices_new RENAME TO devices;
CREATE INDEX IF NOT EXISTS idx_devices_mac ON devices(mac);
CREATE INDEX IF NOT EXISTS idx_devices_status ON devices(status);
-- UNIQUE(ip) — the dedupe pass above ran first. The unique index also serves
-- the `WHERE ip = ?` lookup, so the old non-unique idx_devices_ip is gone.
CREATE UNIQUE INDEX IF NOT EXISTS uq_devices_ip ON devices(ip);

CREATE TABLE topology_nodes_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id INTEGER REFERENCES devices(id) ON DELETE SET NULL,
  label TEXT NOT NULL DEFAULT '',
  node_type TEXT NOT NULL DEFAULT 'device',
  x REAL NOT NULL DEFAULT 0,
  y REAL NOT NULL DEFAULT 0,
  color TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  hidden INTEGER NOT NULL DEFAULT 0,
  type_source TEXT NOT NULL DEFAULT 'auto',
  label_source TEXT NOT NULL DEFAULT 'auto'
);
INSERT INTO topology_nodes_new (id, device_id, label, node_type, x, y, color, created_at, updated_at, hidden, type_source, label_source)
SELECT id, device_id, label, node_type, x, y, color, created_at, updated_at, hidden, type_source, label_source FROM topology_nodes;
DROP TABLE topology_nodes;
ALTER TABLE topology_nodes_new RENAME TO topology_nodes;
-- Partial unique index (from 003, recreated after the rebuild). It also serves
-- device_id lookups, so the old non-unique idx_topology_device is gone.
CREATE UNIQUE INDEX IF NOT EXISTS uq_topology_nodes_device ON topology_nodes(device_id) WHERE device_id IS NOT NULL;

CREATE TABLE topology_edges_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_node_id INTEGER NOT NULL REFERENCES topology_nodes(id) ON DELETE CASCADE,
  target_node_id INTEGER NOT NULL REFERENCES topology_nodes(id) ON DELETE CASCADE,
  label TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'manual',
  created_at TEXT NOT NULL,
  source_interface TEXT NOT NULL DEFAULT '',
  target_interface TEXT NOT NULL DEFAULT '',
  speed_mbps INTEGER,
  link_type TEXT NOT NULL DEFAULT 'physical',
  confidence REAL NOT NULL DEFAULT 0.5,
  updated_at TEXT NOT NULL DEFAULT ''
);
INSERT INTO topology_edges_new (id, source_node_id, target_node_id, label, kind, created_at, source_interface, target_interface, speed_mbps, link_type, confidence, updated_at)
SELECT id, source_node_id, target_node_id, label, kind, created_at, source_interface, target_interface, speed_mbps, link_type, confidence, updated_at FROM topology_edges;
DROP TABLE topology_edges;
ALTER TABLE topology_edges_new RENAME TO topology_edges;
CREATE UNIQUE INDEX IF NOT EXISTS uq_topology_edges_pair ON topology_edges (
  MIN(source_node_id, target_node_id),
  MAX(source_node_id, target_node_id)
);

CREATE TABLE metrics_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  host_id INTEGER NOT NULL REFERENCES managed_hosts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  value REAL NOT NULL,
  unit TEXT NOT NULL DEFAULT '',
  labels TEXT NOT NULL DEFAULT '',
  collected_at TEXT NOT NULL
);
INSERT INTO metrics_new (id, host_id, name, value, unit, labels, collected_at)
SELECT id, host_id, name, value, unit, labels, collected_at FROM metrics;
DROP TABLE metrics;
ALTER TABLE metrics_new RENAME TO metrics;
CREATE INDEX IF NOT EXISTS idx_metrics_host_name_time ON metrics(host_id, name, collected_at);
CREATE INDEX IF NOT EXISTS idx_metrics_time ON metrics(collected_at);

CREATE TABLE storage_disks_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  host_id INTEGER NOT NULL REFERENCES managed_hosts(id) ON DELETE CASCADE,
  device TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  serial TEXT NOT NULL DEFAULT '',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL DEFAULT 'disk',
  status TEXT NOT NULL DEFAULT 'unknown',
  smart_ok INTEGER,
  smart_data TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
INSERT INTO storage_disks_new (id, host_id, device, model, serial, size_bytes, kind, status, smart_ok, smart_data, updated_at)
SELECT id, host_id, device, model, serial, size_bytes, kind, status, smart_ok, smart_data, updated_at FROM storage_disks;
DROP TABLE storage_disks;
ALTER TABLE storage_disks_new RENAME TO storage_disks;
CREATE INDEX IF NOT EXISTS idx_storage_disks_host ON storage_disks(host_id);

CREATE TABLE storage_filesystems_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  host_id INTEGER NOT NULL REFERENCES managed_hosts(id) ON DELETE CASCADE,
  mount_point TEXT NOT NULL DEFAULT '',
  device TEXT NOT NULL DEFAULT '',
  fs_type TEXT NOT NULL DEFAULT '',
  total_bytes INTEGER NOT NULL DEFAULT 0,
  used_bytes INTEGER NOT NULL DEFAULT 0,
  free_bytes INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
INSERT INTO storage_filesystems_new (id, host_id, mount_point, device, fs_type, total_bytes, used_bytes, free_bytes, updated_at)
SELECT id, host_id, mount_point, device, fs_type, total_bytes, used_bytes, free_bytes, updated_at FROM storage_filesystems;
DROP TABLE storage_filesystems;
ALTER TABLE storage_filesystems_new RENAME TO storage_filesystems;
CREATE INDEX IF NOT EXISTS idx_storage_fs_host ON storage_filesystems(host_id);

CREATE TABLE alert_rules_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  severity TEXT NOT NULL DEFAULT 'warning',
  condition TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  cooldown_seconds INTEGER NOT NULL DEFAULT 300,
  throttle_seconds INTEGER NOT NULL DEFAULT 60,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO alert_rules_new (id, name, description, severity, condition, enabled, cooldown_seconds, throttle_seconds, created_by, created_at, updated_at)
SELECT id, name, description, severity, condition, enabled, cooldown_seconds, throttle_seconds, created_by, created_at, updated_at FROM alert_rules;
DROP TABLE alert_rules;
ALTER TABLE alert_rules_new RENAME TO alert_rules;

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

CREATE TABLE notification_channels_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  config TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO notification_channels_new (id, name, type, config, enabled, created_by, created_at, updated_at)
SELECT id, name, type, config, enabled, created_by, created_at, updated_at FROM notification_channels;
DROP TABLE notification_channels;
ALTER TABLE notification_channels_new RENAME TO notification_channels;

CREATE TABLE notifications_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  alert_id INTEGER NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
  channel_id INTEGER NOT NULL REFERENCES notification_channels(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending',
  error TEXT NOT NULL DEFAULT '',
  sent_at TEXT
);
INSERT INTO notifications_new (id, alert_id, channel_id, status, error, sent_at)
SELECT id, alert_id, channel_id, status, error, sent_at FROM notifications;
DROP TABLE notifications;
ALTER TABLE notifications_new RENAME TO notifications;

CREATE TABLE automations_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  trigger TEXT NOT NULL,
  condition TEXT NOT NULL DEFAULT '',
  actions TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  max_executions_per_hour INTEGER NOT NULL DEFAULT 10,
  cooldown_seconds INTEGER NOT NULL DEFAULT 60,
  run_count INTEGER NOT NULL DEFAULT 0,
  last_run_at TEXT,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO automations_new (id, name, description, trigger, condition, actions, enabled, max_executions_per_hour, cooldown_seconds, run_count, last_run_at, created_by, created_at, updated_at)
SELECT id, name, description, trigger, condition, actions, enabled, max_executions_per_hour, cooldown_seconds, run_count, last_run_at, created_by, created_at, updated_at FROM automations;
DROP TABLE automations;
ALTER TABLE automations_new RENAME TO automations;

CREATE TABLE automation_runs_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  automation_id INTEGER NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  triggered_at TEXT NOT NULL,
  condition_met INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'completed',
  result TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
INSERT INTO automation_runs_new (id, automation_id, triggered_at, condition_met, status, result, error, created_at)
SELECT id, automation_id, triggered_at, condition_met, status, result, error, created_at FROM automation_runs;
DROP TABLE automation_runs;
ALTER TABLE automation_runs_new RENAME TO automation_runs;
CREATE INDEX IF NOT EXISTS idx_automation_runs_auto ON automation_runs(automation_id, triggered_at);

CREATE TABLE docker_hosts_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  host TEXT NOT NULL,
  port INTEGER NOT NULL DEFAULT 2375,
  protocol TEXT NOT NULL DEFAULT 'tcp',
  tls_ca TEXT NOT NULL DEFAULT '',
  tls_cert TEXT NOT NULL DEFAULT '',
  tls_key TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  tls_reject_unauthorized INTEGER NOT NULL DEFAULT 1
);
INSERT INTO docker_hosts_new (id, name, description, host, port, protocol, tls_ca, tls_cert, tls_key, enabled, created_by, created_at, updated_at, tls_reject_unauthorized)
SELECT id, name, description, host, port, protocol, tls_ca, tls_cert, tls_key, enabled, created_by, created_at, updated_at, tls_reject_unauthorized FROM docker_hosts;
DROP TABLE docker_hosts;
ALTER TABLE docker_hosts_new RENAME TO docker_hosts;

CREATE TABLE managed_hosts_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  address TEXT NOT NULL,
  host_type TEXT NOT NULL DEFAULT 'agent',
  agent_token_hash TEXT NOT NULL DEFAULT '',
  agent_url TEXT NOT NULL DEFAULT '',
  scrape_interval_ms INTEGER NOT NULL DEFAULT 15000,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_ok_at TEXT,
  last_error TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO managed_hosts_new (id, name, address, host_type, agent_token_hash, agent_url, scrape_interval_ms, enabled, last_ok_at, last_error, created_by, created_at, updated_at)
SELECT id, name, address, host_type, agent_token_hash, agent_url, scrape_interval_ms, enabled, last_ok_at, last_error, created_by, created_at, updated_at FROM managed_hosts;
DROP TABLE managed_hosts;
ALTER TABLE managed_hosts_new RENAME TO managed_hosts;

CREATE TABLE discovery_runs_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subnet TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  found_count INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL
);
INSERT INTO discovery_runs_new (id, subnet, started_at, finished_at, status, found_count, error, created_by)
SELECT id, subnet, started_at, finished_at, status, found_count, error, created_by FROM discovery_runs;
DROP TABLE discovery_runs;
ALTER TABLE discovery_runs_new RENAME TO discovery_runs;

-- token_hash lookup index (refresh token validation on every refresh).
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_hash ON refresh_tokens(token_hash);
