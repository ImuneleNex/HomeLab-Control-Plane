-- HomeLab Control Plane — P1 security hardening (PostgreSQL dialect)
--  - users.token_epoch: per-user access-token generation counter (P1.3)
--  - docker_hosts.tls_reject_unauthorized: opt-in TLS cert verification (P1.5)

ALTER TABLE users ADD COLUMN token_epoch INTEGER NOT NULL DEFAULT 0;

ALTER TABLE docker_hosts ADD COLUMN tls_reject_unauthorized INTEGER NOT NULL DEFAULT 1;
