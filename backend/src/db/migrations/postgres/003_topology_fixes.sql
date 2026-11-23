-- HomeLab Control Plane — topology fixes (PostgreSQL dialect)
-- 1) `hidden` flag: device-backed nodes can be hidden instead of resurrecting
-- 2) node type/label provenance ('auto' vs 'manual') for syncFromDevices
-- 3) partial unique index on device_id — no duplicate node per device
-- 4) unique pair index on topology_edges — no duplicate links between a pair
-- 5) unique (node_id, name) on interfaces — enables upserts from discovery
-- 6) backfill devices.subnet for legacy IPv4 rows (/24 from IP prefix)

ALTER TABLE topology_nodes ADD COLUMN IF NOT EXISTS hidden INTEGER NOT NULL DEFAULT 0;
ALTER TABLE topology_nodes ADD COLUMN IF NOT EXISTS type_source TEXT NOT NULL DEFAULT 'auto';
ALTER TABLE topology_nodes ADD COLUMN IF NOT EXISTS label_source TEXT NOT NULL DEFAULT 'auto';

-- Remove duplicate device-backed nodes (keep the earliest) and their edges,
-- so the partial unique index below can be created on upgraded databases.
DELETE FROM topology_edges e
WHERE e.source_node_id IN (
  SELECT id FROM topology_nodes
  WHERE device_id IS NOT NULL
    AND id NOT IN (
      SELECT DISTINCT ON (device_id) id FROM topology_nodes
      WHERE device_id IS NOT NULL ORDER BY device_id, id
    )
)
OR e.target_node_id IN (
  SELECT id FROM topology_nodes
  WHERE device_id IS NOT NULL
    AND id NOT IN (
      SELECT DISTINCT ON (device_id) id FROM topology_nodes
      WHERE device_id IS NOT NULL ORDER BY device_id, id
    )
);

DELETE FROM topology_nodes
WHERE device_id IS NOT NULL
  AND id NOT IN (
    SELECT DISTINCT ON (device_id) id FROM topology_nodes
    WHERE device_id IS NOT NULL ORDER BY device_id, id
  );

CREATE UNIQUE INDEX IF NOT EXISTS uq_topology_nodes_device
  ON topology_nodes(device_id) WHERE device_id IS NOT NULL;

-- Deduplicate edges that already exist between the same normalized pair.
DELETE FROM topology_edges e USING topology_edges e2
WHERE e.id > e2.id
  AND LEAST(e.source_node_id, e.target_node_id) = LEAST(e2.source_node_id, e2.target_node_id)
  AND GREATEST(e.source_node_id, e.target_node_id) = GREATEST(e2.source_node_id, e2.target_node_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_topology_edges_pair ON topology_edges (
  LEAST(source_node_id, target_node_id),
  GREATEST(source_node_id, target_node_id)
);

-- Interface upsert key for discovery writes (dedupe first — pre-existing
-- duplicate (node_id, name) rows would otherwise block the unique index).
DELETE FROM topology_interfaces i USING topology_interfaces i2
WHERE i.id > i2.id AND i.node_id = i2.node_id AND i.name = i2.name;

CREATE UNIQUE INDEX IF NOT EXISTS uq_topology_interfaces_node_name
  ON topology_interfaces(node_id, name);

-- Backfill subnet for IPv4 devices (best-effort /24 from the IP prefix).
UPDATE devices
SET subnet = split_part(ip, '.', 1) || '.' || split_part(ip, '.', 2) || '.' || split_part(ip, '.', 3) || '.0/24'
WHERE subnet = '' AND ip ~ '^[0-9]{1,3}(\.[0-9]{1,3}){3}$';
