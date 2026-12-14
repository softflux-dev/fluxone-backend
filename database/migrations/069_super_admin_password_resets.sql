CREATE TABLE IF NOT EXISTS super_admin_password_resets (
  super_admin_id   UUID PRIMARY KEY REFERENCES super_admins(id) ON DELETE CASCADE,
  otp_email        TEXT NOT NULL,
  otp_hash         TEXT,
  otp_expires_at   TIMESTAMPTZ NOT NULL,
  otp_sent_at      TIMESTAMPTZ NOT NULL,
  failed_attempts  INTEGER NOT NULL DEFAULT 0,
  reset_token_hash VARCHAR(64) UNIQUE,
  reset_email      TEXT,
  reset_expires_at TIMESTAMPTZ,
  used_at          TIMESTAMPTZ
);
