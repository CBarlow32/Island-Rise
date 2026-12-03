-- Staff accounts page: one-time setup links for new staff and access resets.
-- Additive. Back up first, then run once on an existing srca database.
-- Safe to re-run. Adds no sample data.
BEGIN;

-- One-time setup links for new staff and access resets (hashed tokens only).
CREATE TABLE IF NOT EXISTS srca.staff_invite (
    invite_id    SERIAL PRIMARY KEY,
    token_hash   CHAR(64)     NOT NULL UNIQUE,
    staff_id     INT          REFERENCES srca.staff_user(staff_id) ON DELETE CASCADE,
    email        VARCHAR(255) NOT NULL,
    first_name   VARCHAR(50)  NOT NULL,
    last_name    VARCHAR(50)  NOT NULL,
    role_id      SMALLINT     NOT NULL REFERENCES srca.role(role_id),
    mfa_secret   VARCHAR(255),
    invited_by   INT          REFERENCES srca.staff_user(staff_id),
    expires_at   TIMESTAMPTZ  NOT NULL,
    used_at      TIMESTAMPTZ,
    revoked_at   TIMESTAMPTZ,
    created_at   TIMESTAMPTZ  NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_staff_invite_email ON srca.staff_invite(lower(email));

COMMIT;
