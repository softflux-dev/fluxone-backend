-- Company Admin profile change requests, reviewed by the Super Admin.
CREATE TABLE IF NOT EXISTS profile_change_requests (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id        UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','cancelled')),
  -- { name|email|phone|designation|image: { from, to, reason } }
  fields         JSONB NOT NULL,
  email_verified BOOLEAN NOT NULL DEFAULT false,
  reject_reason  TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at     TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pcr_status_created ON profile_change_requests (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pcr_tenant ON profile_change_requests (tenant_id, created_at DESC);
-- One open request per admin at a time.
CREATE UNIQUE INDEX IF NOT EXISTS uq_pcr_one_pending ON profile_change_requests (user_id) WHERE status = 'pending';
