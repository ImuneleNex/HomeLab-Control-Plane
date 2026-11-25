-- HomeLab Control Plane — hot-read indexes (P3.2, PostgreSQL dialect)
-- Three lookups dominate the read path; each gets a composite index:
--  - metrics(host_id, name, id): dashboard overview (latestByHost does
--    GROUP BY host_id, name + MAX(id)), per-host metric lists and distinct
--    names. The existing (host_id, name, collected_at) index cannot serve
--    MAX(id), so the grouping query had to scan the whole metrics table.
--  - alerts(rule_id, source_type, source_id, id): the upsert/cooldown lookup
--    runs on every rule evaluation (filter + ORDER BY id DESC LIMIT 1);
--    the trailing id column gives the ordering without a sort.
--  - topology_edges(source_node_id, target_node_id): edge dedupe and
--    findEdgeBetween. The uq_topology_edges_pair index is expression-based
--    (MIN/MAX of the pair) and cannot serve equality lookups on the columns.
-- All statements are idempotent (CREATE INDEX IF NOT EXISTS).

CREATE INDEX IF NOT EXISTS idx_metrics_host_name_id ON metrics(host_id, name, id);
CREATE INDEX IF NOT EXISTS idx_alerts_rule_source ON alerts(rule_id, source_type, source_id, id);
CREATE INDEX IF NOT EXISTS idx_topology_edges_src_tgt ON topology_edges(source_node_id, target_node_id);
