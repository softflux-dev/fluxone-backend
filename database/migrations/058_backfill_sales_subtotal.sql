-- The POS never sent "subtotal", so every synced sale was stored with subtotal = 0.
-- Rebuild it from the sale lines (qty × unit price − line discount); bump updated_at so POS history refresh picks it up.
UPDATE sales s
SET subtotal = x.sub, updated_at = now()
FROM (
  SELECT sale_id, round(sum(quantity * unit_price - discount_amount), 2) AS sub
  FROM sale_items
  GROUP BY sale_id
) x
WHERE x.sale_id = s.id
  AND s.subtotal = 0
  AND s.final_amount > 0
  AND x.sub > 0;
