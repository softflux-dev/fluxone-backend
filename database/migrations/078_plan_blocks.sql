-- D29/D30: items blocked because the company is over its plan limit.
-- plan_blocked_by is NULL for normal items, 'system' when the 48-hour rule blocked it, 'admin' when the
-- Company Admin blocked it. Blocked data is kept; only its status changes.
ALTER TABLE branches ADD COLUMN IF NOT EXISTS plan_blocked_by TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS plan_blocked_by TEXT;
ALTER TABLE products ADD COLUMN IF NOT EXISTS plan_blocked_by TEXT;

ALTER TABLE branches DROP CONSTRAINT IF EXISTS branches_plan_blocked_by_check;
ALTER TABLE branches ADD CONSTRAINT branches_plan_blocked_by_check CHECK (plan_blocked_by IN ('system', 'admin'));
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_plan_blocked_by_check;
ALTER TABLE users ADD CONSTRAINT users_plan_blocked_by_check CHECK (plan_blocked_by IN ('system', 'admin'));
ALTER TABLE products DROP CONSTRAINT IF EXISTS products_plan_blocked_by_check;
ALTER TABLE products ADD CONSTRAINT products_plan_blocked_by_check CHECK (plan_blocked_by IN ('system', 'admin'));
