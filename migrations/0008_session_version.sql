-- Server-side session revocation counter for jgz_session cookies.
-- Additive migration: existing users start at session_version = 1.

ALTER TABLE users ADD COLUMN session_version INTEGER NOT NULL DEFAULT 1;
