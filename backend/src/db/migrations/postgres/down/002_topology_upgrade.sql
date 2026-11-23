-- HomeLab Control Plane — topology upgrade rollback (PostgreSQL dialect)
-- Reverses 002_topology_upgrade.sql: drops the added columns and tables.
-- The phone->smartphone data normalization is intentionally not reversed:
-- rollback scripts only revert schema, never user data.

-- Devices: classification provenance and confidence
ALTER TABLE devices DROP COLUMN IF EXISTS model;
ALTER TABLE devices DROP COLUMN IF EXISTS type_source;
ALTER TABLE devices DROP COLUMN IF EXISTS type_confidence;
ALTER TABLE devices DROP COLUMN IF EXISTS subnet;

-- Topology edges: physical/logical links metadata
ALTER TABLE topology_edges DROP COLUMN IF EXISTS source_interface;
ALTER TABLE topology_edges DROP COLUMN IF EXISTS target_interface;
ALTER TABLE topology_edges DROP COLUMN IF EXISTS speed_mbps;
ALTER TABLE topology_edges DROP COLUMN IF EXISTS link_type;
ALTER TABLE topology_edges DROP COLUMN IF EXISTS confidence;
ALTER TABLE topology_edges DROP COLUMN IF EXISTS updated_at;

-- Tables created by the upgrade
DROP TABLE IF EXISTS topology_history;
DROP TABLE IF EXISTS topology_node_groups;
DROP TABLE IF EXISTS topology_groups;
DROP TABLE IF EXISTS topology_interfaces;
