-- Spec 8: a company over a plan limit gets a warning first, and is blocked from adding items after 48 hours.
CREATE TABLE IF NOT EXISTS billing_over_limit (
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  limit_key TEXT NOT NULL,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, limit_key)
);
