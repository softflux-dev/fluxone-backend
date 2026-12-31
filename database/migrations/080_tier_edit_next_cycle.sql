-- Tier edits apply from each company's next billing cycle (Flow 6).
-- A subscription keeps its own copy of the price, billing cycle and limits that were in force. The tier row
-- holds the latest values for new assignments. The copy is refreshed from the tier when the cycle starts.
ALTER TABLE billing_subscriptions ADD COLUMN IF NOT EXISTS price_snapshot NUMERIC(14,2) NULL;
ALTER TABLE billing_subscriptions ADD COLUMN IF NOT EXISTS billing_cycle_snapshot TEXT NULL;
ALTER TABLE billing_subscriptions ADD COLUMN IF NOT EXISTS limits_snapshot JSONB NULL;
-- The date a pending tier edit takes effect for this company (its next billing date; for a free plan, its next month).
ALTER TABLE billing_subscriptions ADD COLUMN IF NOT EXISTS terms_effective_on DATE NULL;

-- Existing subscriptions already use the current tier values, so nothing changes for them.
UPDATE billing_subscriptions s
   SET price_snapshot = t.price,
       billing_cycle_snapshot = t.billing_cycle,
       limits_snapshot = t.limits
  FROM billing_tiers t
 WHERE t.id = s.tier_id AND s.limits_snapshot IS NULL;
