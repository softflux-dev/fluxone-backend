-- Enterprise licence PDFs (Flow 8, for now): the contract is uploaded when the licence is created and is sent with the
-- first milestone invoice. The signed copy is uploaded when the first milestone is marked paid.
-- Contract and NDA templates (spec 8.5) are not built yet.

CREATE TABLE IF NOT EXISTS billing_license_files (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tier_id UUID NOT NULL REFERENCES billing_tiers(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('contract', 'signed')),
  file_name TEXT NOT NULL,
  content BYTEA NOT NULL,
  uploaded_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tier_id, kind)
);
