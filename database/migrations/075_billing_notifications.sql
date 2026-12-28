-- Billing email outbox. Rows are written in the same transaction as the billing change,
-- then sent after commit. dedupe_key makes each reminder go out once.
CREATE TABLE IF NOT EXISTS billing_notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  invoice_id UUID NULL REFERENCES billing_invoices(id) ON DELETE CASCADE,
  template TEXT NOT NULL,
  vars JSONB NOT NULL DEFAULT '{}'::jsonb,
  dedupe_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'stubbed', 'no_recipient', 'failed')),
  recipient TEXT NULL,
  error TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at TIMESTAMPTZ NULL
);
CREATE INDEX IF NOT EXISTS billing_notifications_pending_idx ON billing_notifications (status) WHERE status = 'pending';
