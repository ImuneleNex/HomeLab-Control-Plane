-- HomeLab Control Plane — initial schema rollback (PostgreSQL dialect)
-- Drops every table created by 001_init.sql. schema_migrations is excluded:
-- the migration runner removes the marker row itself after running this.

DROP TABLE IF EXISTS refresh_tokens;
DROP TABLE IF EXISTS device_history;
DROP TABLE IF EXISTS topology_interfaces;
DROP TABLE IF EXISTS topology_node_groups;
DROP TABLE IF EXISTS topology_history;
DROP TABLE IF EXISTS topology_edges;
DROP TABLE IF EXISTS topology_nodes;
DROP TABLE IF EXISTS devices;
DROP TABLE IF EXISTS notifications;
DROP TABLE IF EXISTS alerts;
DROP TABLE IF EXISTS automation_runs;
DROP TABLE IF EXISTS events;
DROP TABLE IF EXISTS discovery_runs;
DROP TABLE IF EXISTS docker_hosts;
DROP TABLE IF EXISTS managed_hosts;
DROP TABLE IF EXISTS metrics;
DROP TABLE IF EXISTS storage_disks;
DROP TABLE IF EXISTS storage_filesystems;
DROP TABLE IF EXISTS alert_rules;
DROP TABLE IF EXISTS notification_channels;
DROP TABLE IF EXISTS automations;
DROP TABLE IF EXISTS audit_logs;
DROP TABLE IF EXISTS users;
DROP TABLE IF EXISTS settings;
