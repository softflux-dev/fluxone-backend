-- Subscriptions and billing invoices, per the Flux One Subscriptions and Invoices spec (v1.0).
-- Limits are stored as JSON: {"maxBranches": {"unlimited": true} | {"value": 0..n}, ...}.

CREATE TABLE IF NOT EXISTS billing_tiers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'standard' CHECK (kind IN ('standard', 'custom', 'enterprise')),
  tenant_id UUID NULL REFERENCES tenants(id) ON DELETE CASCADE,
  description TEXT NOT NULL DEFAULT '',
  price NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (price >= 0),
  billing_cycle TEXT NULL CHECK (billing_cycle IN ('monthly', 'quarterly', 'yearly', 'one_time')),
  limits JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Enterprise white-label details (product name, domain, colour, notes, provisioning status).
  white_label JSONB NULL,
  provisioning_status TEXT NULL CHECK (provisioning_status IN ('Not started', 'In progress', 'Live')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  is_default BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((kind = 'standard') OR (tenant_id IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS billing_tiers_standard_name_uq
  ON billing_tiers (lower(name)) WHERE kind = 'standard';
CREATE UNIQUE INDEX IF NOT EXISTS billing_tiers_one_default_uq
  ON billing_tiers (is_default) WHERE is_default;

CREATE TABLE IF NOT EXISTS billing_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  tier_id UUID NOT NULL REFERENCES billing_tiers(id),
  -- Limits and price are read live from the tier (limit edits apply at once).
  -- Invoices keep their own price snapshot. The name and kind are kept for history.
  tier_name TEXT NOT NULL,
  tier_kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'scheduled', 'ended')),
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NULL,
  changed_by TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS billing_subscriptions_one_active_uq
  ON billing_subscriptions (tenant_id) WHERE status = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS billing_subscriptions_one_scheduled_uq
  ON billing_subscriptions (tenant_id) WHERE status = 'scheduled';
CREATE INDEX IF NOT EXISTS billing_subscriptions_tenant_idx
  ON billing_subscriptions (tenant_id, starts_at DESC);

CREATE TABLE IF NOT EXISTS billing_settings (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  currency TEXT NOT NULL DEFAULT 'PKR',
  payment_term_days INTEGER NOT NULL DEFAULT 7 CHECK (payment_term_days >= 0),
  support_email TEXT NOT NULL DEFAULT '',
  support_phone TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO billing_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS billing_audit_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NULL,
  target_label TEXT NOT NULL DEFAULT '',
  old_value JSONB NULL,
  new_value JSONB NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS billing_audit_log_created_idx ON billing_audit_log (created_at DESC);

-- billing_invoices becomes the spec's Billing Invoice. Existing rows keep their data.
ALTER TABLE billing_invoices ADD COLUMN IF NOT EXISTS display_id TEXT NULL;
ALTER TABLE billing_invoices ADD COLUMN IF NOT EXISTS subscription_id UUID NULL REFERENCES billing_subscriptions(id);
ALTER TABLE billing_invoices ADD COLUMN IF NOT EXISTS plan_name TEXT NOT NULL DEFAULT '';
ALTER TABLE billing_invoices ADD COLUMN IF NOT EXISTS invoice_type TEXT NOT NULL DEFAULT 'subscription';
ALTER TABLE billing_invoices ADD COLUMN IF NOT EXISTS period_start DATE NULL;
ALTER TABLE billing_invoices ADD COLUMN IF NOT EXISTS period_end DATE NULL;
ALTER TABLE billing_invoices ADD COLUMN IF NOT EXISTS issue_date DATE NULL;
ALTER TABLE billing_invoices ADD COLUMN IF NOT EXISTS due_date DATE NULL;
ALTER TABLE billing_invoices ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ NULL;
ALTER TABLE billing_invoices ADD COLUMN IF NOT EXISTS payment_reference TEXT NULL;
ALTER TABLE billing_invoices ADD COLUMN IF NOT EXISTS reason TEXT NULL;

ALTER TABLE billing_invoices DROP CONSTRAINT IF EXISTS billing_invoices_status_check;
ALTER TABLE billing_invoices ALTER COLUMN status SET DEFAULT 'unpaid';
UPDATE billing_invoices SET status = 'unpaid' WHERE status NOT IN ('paid');
ALTER TABLE billing_invoices ADD CONSTRAINT billing_invoices_status_check
  CHECK (status IN ('upcoming', 'unpaid', 'overdue', 'paid', 'cancelled'));
ALTER TABLE billing_invoices DROP CONSTRAINT IF EXISTS billing_invoices_invoice_type_check;
ALTER TABLE billing_invoices ADD CONSTRAINT billing_invoices_invoice_type_check
  CHECK (invoice_type IN ('subscription', 'custom', 'enterprise', 'manual'));

CREATE UNIQUE INDEX IF NOT EXISTS billing_invoices_display_id_uq
  ON billing_invoices (display_id) WHERE display_id IS NOT NULL;
CREATE SEQUENCE IF NOT EXISTS billing_invoice_seq;

-- Existing rows get a legacy display id and dates, so the super admin table can show them.
UPDATE billing_invoices
SET display_id = 'BIL-LEG-' || upper(substr(id::text, 1, 8)),
    issue_date = billed_at::date,
    due_date = billed_at::date,
    invoice_type = 'manual'
WHERE display_id IS NULL;
