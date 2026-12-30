-- Enterprise White-Label License (Flow 8): milestone payments, licence issue date and delivery type.
-- The fee is paid in named milestones. Each milestone is invoiced, reminded and tracked on its own.
-- The provisioning status is removed from the spec; its column is no longer written or read (dropped in a later migration once confirmed).

ALTER TABLE billing_tiers ADD COLUMN IF NOT EXISTS license_issue_date DATE NULL;
ALTER TABLE billing_tiers ADD COLUMN IF NOT EXISTS delivery_type TEXT NULL CHECK (delivery_type IN ('hosting', 'source_code'));

CREATE TABLE IF NOT EXISTS billing_license_milestones (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tier_id UUID NOT NULL REFERENCES billing_tiers(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  name TEXT NOT NULL,
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  note TEXT NOT NULL DEFAULT '',
  -- The date the milestone invoice is sent to the Company Admin. Set when the previous milestone is paid.
  send_on DATE NULL,
  -- Linked once the milestone is issued. A milestone whose invoice is cancelled goes back to unlinked.
  invoice_id UUID NULL REFERENCES billing_invoices(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tier_id, seq)
);

CREATE UNIQUE INDEX IF NOT EXISTS billing_license_milestones_invoice_uq
  ON billing_license_milestones (invoice_id) WHERE invoice_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS billing_license_milestones_due_idx
  ON billing_license_milestones (send_on) WHERE invoice_id IS NULL AND send_on IS NOT NULL;
