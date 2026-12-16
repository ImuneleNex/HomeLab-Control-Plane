-- Down (PostgreSQL): drop refresh token family scoping.
DROP INDEX IF EXISTS idx_refresh_tokens_family;
ALTER TABLE refresh_tokens DROP COLUMN family_id;
