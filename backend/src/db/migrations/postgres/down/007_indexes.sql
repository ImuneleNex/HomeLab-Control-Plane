-- HomeLab Control Plane — rollback 007_indexes.sql (PostgreSQL dialect)

DROP INDEX IF EXISTS idx_metrics_host_name_id;
DROP INDEX IF EXISTS idx_alerts_rule_source;
DROP INDEX IF EXISTS idx_topology_edges_src_tgt;
