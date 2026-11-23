-- HomeLab Control Plane — topology upgrade (PostgreSQL dialect)
-- Adds device classification metadata, richer link metadata, network
-- interfaces, user groups and change history for the topology module.

-- Devices: classification provenance and confidence
ALTER TABLE devices ADD COLUMN IF NOT EXISTS model TEXT NOT NULL DEFAULT '';
ALTER TABLE devices ADD COLUMN IF NOT EXISTS type_source TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE devices ADD COLUMN IF NOT EXISTS type_confidence REAL NOT NULL DEFAULT 0;
ALTER TABLE devices ADD COLUMN IF NOT EXISTS subnet TEXT NOT NULL DEFAULT '';

-- Normalise legacy 'phone' classification to the new 'smartphone' category.
UPDATE devices SET device_type = 'smartphone' WHERE device_type = 'phone';

-- Topology edges: physical/logical links with interfaces, speed and confidence
ALTER TABLE topology_edges ADD COLUMN IF NOT EXISTS source_interface TEXT NOT NULL DEFAULT '';
ALTER TABLE topology_edges ADD COLUMN IF NOT EXISTS target_interface TEXT NOT NULL DEFAULT '';
ALTER TABLE topology_edges ADD COLUMN IF NOT EXISTS speed_mbps INTEGER;
ALTER TABLE topology_edges ADD COLUMN IF NOT EXISTS link_type TEXT NOT NULL DEFAULT 'physical';
ALTER TABLE topology_edges ADD COLUMN IF NOT EXISTS confidence REAL NOT NULL DEFAULT 0.5;
ALTER TABLE topology_edges ADD COLUMN IF NOT EXISTS updated_at TEXT NOT NULL DEFAULT '';

-- Network interfaces attached to topology nodes
CREATE TABLE IF NOT EXISTS topology_interfaces (
  id BIGSERIAL PRIMARY KEY,
  node_id BIGINT NOT NULL REFERENCES topology_nodes(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  mac TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT '',
  speed_mbps INTEGER,
  status TEXT NOT NULL DEFAULT 'unknown',
  vlan_id INTEGER,
  if_type TEXT NOT NULL DEFAULT 'ethernet',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_topology_interfaces_node ON topology_interfaces(node_id);

-- User-defined node groups
CREATE TABLE IF NOT EXISTS topology_groups (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS topology_node_groups (
  node_id BIGINT NOT NULL REFERENCES topology_nodes(id) ON DELETE CASCADE,
  group_id BIGINT NOT NULL REFERENCES topology_groups(id) ON DELETE CASCADE,
  PRIMARY KEY (node_id, group_id)
);
CREATE INDEX IF NOT EXISTS idx_topology_node_groups_group ON topology_node_groups(group_id);

-- Change history for topology entities (fields, links, interfaces)
CREATE TABLE IF NOT EXISTS topology_history (
  id BIGSERIAL PRIMARY KEY,
  node_id BIGINT NOT NULL REFERENCES topology_nodes(id) ON DELETE CASCADE,
  field TEXT NOT NULL,
  old_value TEXT NOT NULL DEFAULT '',
  new_value TEXT NOT NULL DEFAULT '',
  changed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_topology_history_node ON topology_history(node_id, changed_at);
