-- HomeLab Control Plane — foreign keys, unique device IP, token index (PostgreSQL) (P2.18)
-- Mirrors sqlite/006_fk_unique.sql: dedupe pass first, then the constraints.
-- PostgreSQL adds FKs with ALTER TABLE — no table rebuilds required.

-- ================= cleanup (must pass once the constraints exist) =================

-- devices: keep the earliest device per IP so UNIQUE(ip) can be created.
DELETE FROM devices WHERE id NOT IN (SELECT MIN(id) FROM devices GROUP BY ip);

-- topology_nodes: dangling device_id -> NULL (keep the node, unlink it).
UPDATE topology_nodes SET device_id = NULL
WHERE device_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM devices WHERE devices.id = topology_nodes.device_id);

-- Re-dedupe device-backed nodes (same as sqlite 006).
DELETE FROM topology_nodes
WHERE device_id IS NOT NULL
  AND id NOT IN (SELECT MIN(id) FROM topology_nodes WHERE device_id IS NOT NULL GROUP BY device_id);

-- topology_edges: drop edges with missing endpoints.
DELETE FROM topology_edges
WHERE NOT EXISTS (SELECT 1 FROM topology_nodes n WHERE n.id = topology_edges.source_node_id)
   OR NOT EXISTS (SELECT 1 FROM topology_nodes n WHERE n.id = topology_edges.target_node_id);

-- Re-dedupe edges by normalized pair.
DELETE FROM topology_edges e USING topology_edges e2
WHERE e.id > e2.id
  AND LEAST(e.source_node_id, e.target_node_id) = LEAST(e2.source_node_id, e2.target_node_id)
  AND GREATEST(e.source_node_id, e.target_node_id) = GREATEST(e2.source_node_id, e2.target_node_id);

-- metrics / storage: drop rows whose host is gone.
DELETE FROM metrics WHERE NOT EXISTS (SELECT 1 FROM managed_hosts WHERE managed_hosts.id = metrics.host_id);
DELETE FROM storage_disks WHERE NOT EXISTS (SELECT 1 FROM managed_hosts WHERE managed_hosts.id = storage_disks.host_id);
DELETE FROM storage_filesystems WHERE NOT EXISTS (SELECT 1 FROM managed_hosts WHERE managed_hosts.id = storage_filesystems.host_id);

-- alerts: dangling rule_id -> NULL.
UPDATE alerts SET rule_id = NULL
WHERE rule_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM alert_rules WHERE alert_rules.id = alerts.rule_id);

-- notifications: drop rows whose alert or channel is gone.
DELETE FROM notifications
WHERE NOT EXISTS (SELECT 1 FROM alerts WHERE alerts.id = notifications.alert_id)
   OR NOT EXISTS (SELECT 1 FROM notification_channels WHERE notification_channels.id = notifications.channel_id);

-- automation_runs: drop runs whose automation is gone.
DELETE FROM automation_runs WHERE NOT EXISTS (SELECT 1 FROM automations WHERE automations.id = automation_runs.automation_id);

-- *_created_by: dangling user references -> NULL.
UPDATE devices SET created_by = NULL WHERE created_by IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users WHERE users.id = devices.created_by);
UPDATE docker_hosts SET created_by = NULL WHERE created_by IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users WHERE users.id = docker_hosts.created_by);
UPDATE managed_hosts SET created_by = NULL WHERE created_by IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users WHERE users.id = managed_hosts.created_by);
UPDATE alert_rules SET created_by = NULL WHERE created_by IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users WHERE users.id = alert_rules.created_by);
UPDATE notification_channels SET created_by = NULL WHERE created_by IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users WHERE users.id = notification_channels.created_by);
UPDATE automations SET created_by = NULL WHERE created_by IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users WHERE users.id = automations.created_by);
UPDATE discovery_runs SET created_by = NULL WHERE created_by IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users WHERE users.id = discovery_runs.created_by);

-- ================= unique device IP =================

CREATE UNIQUE INDEX IF NOT EXISTS uq_devices_ip ON devices(ip);

-- ================= foreign keys =================

ALTER TABLE devices ADD CONSTRAINT fk_devices_created_by FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE topology_nodes ADD CONSTRAINT fk_topology_nodes_device FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE SET NULL;
ALTER TABLE topology_edges ADD CONSTRAINT fk_topology_edges_source FOREIGN KEY (source_node_id) REFERENCES topology_nodes(id) ON DELETE CASCADE;
ALTER TABLE topology_edges ADD CONSTRAINT fk_topology_edges_target FOREIGN KEY (target_node_id) REFERENCES topology_nodes(id) ON DELETE CASCADE;
ALTER TABLE metrics ADD CONSTRAINT fk_metrics_host FOREIGN KEY (host_id) REFERENCES managed_hosts(id) ON DELETE CASCADE;
ALTER TABLE storage_disks ADD CONSTRAINT fk_storage_disks_host FOREIGN KEY (host_id) REFERENCES managed_hosts(id) ON DELETE CASCADE;
ALTER TABLE storage_filesystems ADD CONSTRAINT fk_storage_fs_host FOREIGN KEY (host_id) REFERENCES managed_hosts(id) ON DELETE CASCADE;
ALTER TABLE alert_rules ADD CONSTRAINT fk_alert_rules_created_by FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE alerts ADD CONSTRAINT fk_alerts_rule FOREIGN KEY (rule_id) REFERENCES alert_rules(id) ON DELETE SET NULL;
ALTER TABLE notification_channels ADD CONSTRAINT fk_notification_channels_created_by FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE notifications ADD CONSTRAINT fk_notifications_alert FOREIGN KEY (alert_id) REFERENCES alerts(id) ON DELETE CASCADE;
ALTER TABLE notifications ADD CONSTRAINT fk_notifications_channel FOREIGN KEY (channel_id) REFERENCES notification_channels(id) ON DELETE CASCADE;
ALTER TABLE automations ADD CONSTRAINT fk_automations_created_by FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE automation_runs ADD CONSTRAINT fk_automation_runs_auto FOREIGN KEY (automation_id) REFERENCES automations(id) ON DELETE CASCADE;
ALTER TABLE docker_hosts ADD CONSTRAINT fk_docker_hosts_created_by FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE managed_hosts ADD CONSTRAINT fk_managed_hosts_created_by FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE discovery_runs ADD CONSTRAINT fk_discovery_runs_created_by FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL;

-- ================= token_hash lookup index =================

CREATE INDEX IF NOT EXISTS idx_refresh_tokens_hash ON refresh_tokens(token_hash);
