-- HomeLab Control Plane — alerts.source_id → TEXT (PostgreSQL dialect)
--
-- alerts.source_id is polymorphic: device / managed_host sources carry numeric
-- ids, but docker container sources carry 64-char hex ids. A BIGINT column
-- rejected the hex ids outright (rule evaluation failed on every docker
-- alert). Align the column type with events.source_id (TEXT).
-- Dependent indexes (idx_alerts_rule_source) are rebuilt automatically.

ALTER TABLE alerts ALTER COLUMN source_id TYPE TEXT USING source_id::text;
