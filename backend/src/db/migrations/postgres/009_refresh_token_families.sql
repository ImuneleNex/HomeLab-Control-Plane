-- HomeLab Control Plane — refresh token families (PostgreSQL dialect)
--
-- A token family is created on login/register and stays the same across
-- rotations. Replaying a revoked refresh token now revokes only that family,
-- so an attacker holding an old token cannot log out other sessions.

ALTER TABLE refresh_tokens ADD COLUMN family_id TEXT NOT NULL DEFAULT '';
UPDATE refresh_tokens SET family_id = CAST(id AS TEXT) WHERE family_id = '';
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_family ON refresh_tokens(user_id, family_id);
