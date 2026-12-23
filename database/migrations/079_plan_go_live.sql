-- A plan's limits are enforced only once it is live: when its activation invoice is paid, or at once when
-- nothing is due (free plan, downgrade, no charge). Until then the previous live plan stays in force.
ALTER TABLE billing_subscriptions ADD COLUMN IF NOT EXISTS live_at TIMESTAMPTZ NULL;
ALTER TABLE billing_subscriptions ADD COLUMN IF NOT EXISTS activation_invoice_id UUID NULL
  REFERENCES billing_invoices(id) ON DELETE SET NULL;
-- Plans that already exist were in force, so they are live from their start.
UPDATE billing_subscriptions SET live_at = starts_at WHERE live_at IS NULL AND status IN ('active', 'ended');
