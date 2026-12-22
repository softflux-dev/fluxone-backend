// Both dashboards bind tenant ID as $1 and the authorized branch (or null) as $2.
export const DASHBOARD_PRODUCTS_SQL = `
  FROM products p
  WHERE p.tenant_id = $1
    AND ($2::uuid IS NULL OR p.branch_id = $2)
    AND p.status = 'active'
    AND p.type IS DISTINCT FROM 'variant'
`

export const STOCK_COUNTS_SQL = `
  SELECT
    count(*) FILTER (WHERE p.quantity <= 0)::int AS "outOfStock",
    count(*) FILTER (WHERE p.quantity > 0 AND p.quantity <= p.reorder_point)::int AS "lowStock"
  ${DASHBOARD_PRODUCTS_SQL}
`
