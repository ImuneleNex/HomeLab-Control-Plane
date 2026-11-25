-- HomeLab Control Plane — hot-read indexes (P3.2, SQLite dialect)
-- Same rationale as the PostgreSQL migration: composite indexes for the three
-- hot lookups (metrics GROUP BY + MAX(id), alert upsert lookup, edge dedupe).
-- CREATE INDEX IF NOT EXISTS keeps the migration idempotent.

CREATE INDEX IF NOT EXISTS idx_metrics_host_name_id ON metrics(host_id, name, id);
CREATE INDEX IF NOT EXISTS idx_alerts_rule_source ON alerts(rule_id, source_type, source_id, id);
CREATE INDEX IF NOT EXISTS idx_topology_edges_src_tgt ON topology_edges(source_node_id, target_node_id);
