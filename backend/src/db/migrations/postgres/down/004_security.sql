-- Rollback 004_security.sql (PostgreSQL dialect)

ALTER TABLE docker_hosts DROP COLUMN tls_reject_unauthorized;

ALTER TABLE users DROP COLUMN token_epoch;
