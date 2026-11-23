-- HomeLab Control Plane — topology upgrade rollback (SQLite dialect)
-- Reverses 002_topology_upgrade.sql: drops the added columns and tables.
-- The phone->smartphone data normalization is intentionally not reversed:
-- rollback scripts only revert schema, never user data.

-- Devices: classification provenance and confidence
ALTER TABLE devices DROP COLUMN model;
ALTER TABLE devices DROP COLUMN type_source;
ALTER TABLE devices DROP COLUMN type_confidence;
ALTER TABLE devices DROP COLUMN subnet;

-- Topology edges: physical/logical links metadata
ALTER TABLE topology_edges DROP COLUMN source_interface;
ALTER TABLE topology_edges DROP COLUMN target_interface;
ALTER TABLE topology_edges DROP COLUMN speed_mbps;
ALTER TABLE topology_edges DROP COLUMN link_type;
ALTER TABLE topology_edges DROP COLUMN confidence;
ALTER TABLE topology_edges DROP COLUMN updated_at;

-- Tables created by the upgrade
DROP TABLE IF EXISTS topology_history;
DROP TABLE IF EXISTS topology_node_groups;
DROP TABLE IF EXISTS topology_groups;
DROP TABLE IF EXISTS topology_interfaces;
