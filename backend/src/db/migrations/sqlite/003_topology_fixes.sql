-- HomeLab Control Plane — topology fixes (SQLite dialect)
-- 1) `hidden` flag: device-backed nodes can be hidden instead of resurrecting
-- 2) node type/label provenance ('auto' vs 'manual') for syncFromDevices
-- 3) partial unique index on device_id — no duplicate node per device
-- 4) unique pair index on topology_edges — no duplicate links between a pair
-- 5) unique (node_id, name) on interfaces — enables upserts from discovery
-- 6) backfill devices.subnet for legacy IPv4 rows (/24 from IP prefix)

ALTER TABLE topology_nodes ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0;
ALTER TABLE topology_nodes ADD COLUMN type_source TEXT NOT NULL DEFAULT 'auto';
ALTER TABLE topology_nodes ADD COLUMN label_source TEXT NOT NULL DEFAULT 'auto';

-- Remove duplicate device-backed nodes (keep the earliest) and their edges,
-- so the partial unique index below can be created on upgraded databases.
DELETE FROM topology_edges
WHERE source_node_id IN (
  SELECT id FROM topology_nodes
  WHERE device_id IS NOT NULL
    AND id NOT IN (SELECT MIN(id) FROM topology_nodes WHERE device_id IS NOT NULL GROUP BY device_id)
)
OR target_node_id IN (
  SELECT id FROM topology_nodes
  WHERE device_id IS NOT NULL
    AND id NOT IN (SELECT MIN(id) FROM topology_nodes WHERE device_id IS NOT NULL GROUP BY device_id)
);

DELETE FROM topology_nodes
WHERE device_id IS NOT NULL
  AND id NOT IN (SELECT MIN(id) FROM topology_nodes WHERE device_id IS NOT NULL GROUP BY device_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_topology_nodes_device
  ON topology_nodes(device_id) WHERE device_id IS NOT NULL;

-- Deduplicate edges that already exist between the same normalized pair.
DELETE FROM topology_edges WHERE id NOT IN (
  SELECT MIN(id) FROM topology_edges
  GROUP BY MIN(source_node_id, target_node_id), MAX(source_node_id, target_node_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_topology_edges_pair ON topology_edges (
  MIN(source_node_id, target_node_id),
  MAX(source_node_id, target_node_id)
);

-- Interface upsert key for discovery writes (dedupe first — pre-existing
-- duplicate (node_id, name) rows would otherwise block the unique index).
DELETE FROM topology_interfaces WHERE id NOT IN (
  SELECT MIN(id) FROM topology_interfaces GROUP BY node_id, name
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_topology_interfaces_node_name
  ON topology_interfaces(node_id, name);

-- Backfill subnet for IPv4 devices (best-effort /24 from the IP prefix).
UPDATE devices
SET subnet = printf('%d.%d.%d.0/24',
  CAST(substr(ip, 1, instr(ip, '.') - 1) AS INTEGER),
  CAST(substr(substr(ip, instr(ip, '.') + 1), 1, instr(substr(ip, instr(ip, '.') + 1), '.') - 1) AS INTEGER),
  CAST(substr(substr(substr(ip, instr(ip, '.') + 1), instr(substr(ip, instr(ip, '.') + 1), '.') + 1), 1, instr(substr(substr(ip, instr(ip, '.') + 1), instr(substr(ip, instr(ip, '.') + 1), '.') + 1), '.') - 1) AS INTEGER)
)
WHERE subnet = '' AND ip GLOB '*.*.*.*' AND ip NOT LIKE '% %';
