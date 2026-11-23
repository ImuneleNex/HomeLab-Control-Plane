-- HomeLab Control Plane — topology fixes rollback (PostgreSQL dialect)
-- Reverses 003_topology_fixes.sql: drops the added columns and the unique
-- indexes. Deduplication DELETEs and the subnet backfill are data changes and
-- are intentionally not reversed (rollback reverts schema, not data).

-- Unique indexes created by the migration
DROP INDEX IF EXISTS uq_topology_nodes_device;
DROP INDEX IF EXISTS uq_topology_edges_pair;
DROP INDEX IF EXISTS uq_topology_interfaces_node_name;

-- Columns added by the migration
ALTER TABLE topology_nodes DROP COLUMN IF EXISTS hidden;
ALTER TABLE topology_nodes DROP COLUMN IF EXISTS type_source;
ALTER TABLE topology_nodes DROP COLUMN IF EXISTS label_source;
