-- Remove current bundle tax links and refresh the affected products in POS sync.
WITH removed AS (
  DELETE FROM product_taxes pt
  USING products p
  WHERE p.tenant_id = pt.tenant_id AND p.id = pt.product_id
    AND p.type = 'bundle'
  RETURNING pt.tenant_id, pt.product_id
)
UPDATE products p
SET updated_at = now()
FROM removed r
WHERE p.tenant_id = r.tenant_id AND p.id = r.product_id;
