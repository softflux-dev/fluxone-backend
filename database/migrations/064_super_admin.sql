-- Super Admin portal (phase 1): platform admins, company profile fields,
-- block status, set-password invites and a per-company audit log.

-- Platform-level admins. Not tenant-scoped, so they live outside `users`.
CREATE TABLE IF NOT EXISTS super_admins (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  full_name     TEXT NOT NULL,
  email         TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  phone         TEXT,
  designation   TEXT,
  is_active     BOOLEAN NOT NULL DEFAULT true,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_super_admins_email ON super_admins (lower(email));

CREATE TABLE IF NOT EXISTS super_admin_sessions (
  id                  UUID PRIMARY KEY,
  super_admin_id      UUID NOT NULL REFERENCES super_admins(id) ON DELETE CASCADE,
  token_hash          TEXT NOT NULL UNIQUE,
  expires_at          TIMESTAMPTZ NOT NULL,
  absolute_expires_at TIMESTAMPTZ NOT NULL,
  revoked_at          TIMESTAMPTZ,
  last_seen_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sa_sessions_admin ON super_admin_sessions (super_admin_id) WHERE revoked_at IS NULL;

-- One pending email-change code per Super Admin (new email is verified before it is applied).
CREATE TABLE IF NOT EXISTS super_admin_email_otps (
  super_admin_id UUID PRIMARY KEY REFERENCES super_admins(id) ON DELETE CASCADE,
  new_email      TEXT NOT NULL,
  code_hash      TEXT NOT NULL,
  attempts       INTEGER NOT NULL DEFAULT 0,
  expires_at     TIMESTAMPTZ NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Company profile + block state (managed by the Super Admin).
ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS industry       TEXT,
  ADD COLUMN IF NOT EXISTS description    TEXT,
  ADD COLUMN IF NOT EXISTS country        TEXT,
  ADD COLUMN IF NOT EXISTS state          TEXT,
  ADD COLUMN IF NOT EXISTS city           TEXT,
  ADD COLUMN IF NOT EXISTS address        TEXT,
  ADD COLUMN IF NOT EXISTS status         TEXT NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS blocked_reason TEXT,
  ADD COLUMN IF NOT EXISTS blocked_at     TIMESTAMPTZ;
ALTER TABLE tenants DROP CONSTRAINT IF EXISTS tenants_status_check;
ALTER TABLE tenants ADD CONSTRAINT tenants_status_check CHECK (status IN ('active', 'blocked'));

-- Company Admin: job title, and whether they have chosen a password yet
-- (false until they use the set-password link; existing users are already set).
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS designation  TEXT,
  ADD COLUMN IF NOT EXISTS password_set BOOLEAN NOT NULL DEFAULT true;

-- Set-password links share the password_resets table; purpose keeps them apart from OTP resets.
ALTER TABLE password_resets
  ADD COLUMN IF NOT EXISTS purpose TEXT NOT NULL DEFAULT 'reset';

-- Company history. actor_role is the role only, never a person's name.
CREATE TABLE IF NOT EXISTS tenant_audit_log (
  id         BIGSERIAL PRIMARY KEY,
  tenant_id  UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  action     TEXT NOT NULL,
  actor_role TEXT NOT NULL CHECK (actor_role IN ('super_admin', 'company_admin')),
  notes      TEXT,
  meta       JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_tenant_audit_tenant ON tenant_audit_log (tenant_id, created_at DESC);
