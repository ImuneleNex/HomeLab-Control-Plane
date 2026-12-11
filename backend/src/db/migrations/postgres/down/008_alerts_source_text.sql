-- Down (PostgreSQL): restore alerts.source_id to BIGINT.
-- Numeric source ids convert back; non-numeric values (docker container ids)
-- cannot be represented as BIGINT and are set to NULL — the alert rows and
-- their notifications remain intact.

ALTER TABLE alerts ALTER COLUMN source_id TYPE BIGINT
  USING (CASE WHEN source_id ~ '^[0-9]+$' THEN source_id::bigint ELSE NULL END);
