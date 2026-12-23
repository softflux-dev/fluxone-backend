-- Plan change money (decisions D39-D42).
-- credit: amount kept from a cheaper plan change, applied to the next invoice of this subscription.
-- adjusts_period: the change happens inside a paid period (immediate or chosen time), so no full first invoice is issued.
ALTER TABLE billing_subscriptions ADD COLUMN IF NOT EXISTS credit NUMERIC(12,2) NOT NULL DEFAULT 0;
ALTER TABLE billing_subscriptions ADD COLUMN IF NOT EXISTS adjusts_period BOOLEAN NOT NULL DEFAULT false;
