export const ACTIVE_SKU = "p.status = 'active' AND p.type <> 'bundle' AND (p.type <> 'variant' OR p.parent_id IS NOT NULL)"

// Both dashboards bind tenant ID as $1 and the authorized branch (or null) as $2.
export const STOCK_PRODUCT_WHERE = `
  WHERE p.tenant_id = $1
    AND ($2::uuid IS NULL OR p.branch_id = $2)
    AND ${ACTIVE_SKU}
`

export const DASHBOARD_PRODUCTS_SQL = `FROM products p ${STOCK_PRODUCT_WHERE}`

export const STOCK_COUNTS_SQL = `
  SELECT
    count(*) FILTER (WHERE p.quantity <= 0)::int AS "outOfStock",
    count(*) FILTER (WHERE p.quantity > 0 AND p.quantity <= p.reorder_point)::int AS "lowStock"
  ${DASHBOARD_PRODUCTS_SQL}
`

// Admin and Branch Manager use the same live inventory query.
// $1 is the tenant ID and $2 is the authorized array of branch IDs.
export const BRANCH_INVENTORY_SQL = `
      SELECT
        b.id AS "branchId",
        b.name AS "branchName",
        count(p.id)::int AS "totalSkus",
        count(p.id) FILTER (
          WHERE p.quantity > p.reorder_point
        )::int AS "healthyStock",
        count(p.id) FILTER (
          WHERE p.quantity > 0
            AND p.quantity <= p.reorder_point
        )::int AS "lowStock",
        count(p.id) FILTER (
          WHERE p.quantity > 0
            AND p.quantity <= GREATEST(p.reorder_point * 0.25, 1)
            AND p.quantity <= p.reorder_point
        )::int AS "criticalStock",
        count(p.id) FILTER (
          WHERE p.quantity <= 0
        )::int AS "outOfStock",
        COALESCE(sum(p.quantity), 0)::float8 AS "totalUnits",
        COALESCE(
          sum(p.quantity * COALESCE(p.purchase_price, 0)),
          0
        )::float8 AS valuation
      FROM branches b
      LEFT JOIN products p
        ON p.tenant_id = b.tenant_id
       AND p.status = 'active'
       AND p.branch_id = b.id
      WHERE b.tenant_id = $1
        AND ($2::uuid[] IS NULL OR b.id = ANY($2::uuid[]))
      GROUP BY b.id, b.name
      ORDER BY b.name ASC
    `

export function inventoryCounts(row) {
  // The database low-stock count includes critical SKUs. Each slice must be exclusive.
  const low = row.lowStock || 0
  const critical = Math.min(row.criticalStock || 0, low)
  return {
    healthyStock: row.healthyStock || 0,
    lowStock: Math.max(low - critical, 0),
    criticalStock: critical,
    outOfStock: row.outOfStock || 0,
    totalSkus: row.totalSkus || 0,
  }
}
