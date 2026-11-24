-- HomeLab Control Plane — rollback 006_fk_unique.sql (PostgreSQL dialect)
-- Reverses the constraints/indexes added by 006. Deduplication DELETEs are
-- data changes and are intentionally not reversed.

ALTER TABLE devices DROP CONSTRAINT IF EXISTS fk_devices_created_by;
ALTER TABLE topology_nodes DROP CONSTRAINT IF EXISTS fk_topology_nodes_device;
ALTER TABLE topology_edges DROP CONSTRAINT IF EXISTS fk_topology_edges_source;
ALTER TABLE topology_edges DROP CONSTRAINT IF EXISTS fk_topology_edges_target;
ALTER TABLE metrics DROP CONSTRAINT IF EXISTS fk_metrics_host;
ALTER TABLE storage_disks DROP CONSTRAINT IF EXISTS fk_storage_disks_host;
ALTER TABLE storage_filesystems DROP CONSTRAINT IF EXISTS fk_storage_fs_host;
ALTER TABLE alert_rules DROP CONSTRAINT IF EXISTS fk_alert_rules_created_by;
ALTER TABLE alerts DROP CONSTRAINT IF EXISTS fk_alerts_rule;
ALTER TABLE notification_channels DROP CONSTRAINT IF EXISTS fk_notification_channels_created_by;
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS fk_notifications_alert;
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS fk_notifications_channel;
ALTER TABLE automations DROP CONSTRAINT IF EXISTS fk_automations_created_by;
ALTER TABLE automation_runs DROP CONSTRAINT IF EXISTS fk_automation_runs_auto;
ALTER TABLE docker_hosts DROP CONSTRAINT IF EXISTS fk_docker_hosts_created_by;
ALTER TABLE managed_hosts DROP CONSTRAINT IF EXISTS fk_managed_hosts_created_by;
ALTER TABLE discovery_runs DROP CONSTRAINT IF EXISTS fk_discovery_runs_created_by;

DROP INDEX IF EXISTS uq_devices_ip;
DROP INDEX IF EXISTS idx_refresh_tokens_hash;
