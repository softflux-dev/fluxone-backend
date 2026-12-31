-- Custom plans assigned on creation and enterprise licenses were saved without a go-live link, so they never took effect.
-- Link each one to its first invoice. If that invoice is already paid, or none is due, the plan is live now.
WITH stuck AS (
  SELECT s.id, s.starts_at, i.id AS invoice_id, i.status AS invoice_status
  FROM billing_subscriptions s
  LEFT JOIN LATERAL (
    SELECT id, status FROM billing_invoices
    WHERE subscription_id = s.id AND status IN ('unpaid', 'overdue', 'paid')
    ORDER BY issue_date, created_at LIMIT 1
  ) i ON true
  WHERE s.status = 'active' AND s.live_at IS NULL AND s.activation_invoice_id IS NULL
    AND s.tier_kind IN ('custom', 'enterprise')
    -- A cancelled first invoice is not a payment: leave that plan for the Super Admin to assign again.
    AND (i.id IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM billing_invoices c WHERE c.subscription_id = s.id AND c.status = 'cancelled'))
)
UPDATE billing_subscriptions s
SET activation_invoice_id = CASE WHEN stuck.invoice_status IN ('unpaid', 'overdue') THEN stuck.invoice_id END,
    live_at = CASE WHEN stuck.invoice_status IN ('unpaid', 'overdue') THEN NULL ELSE now() END
FROM stuck WHERE stuck.id = s.id;
