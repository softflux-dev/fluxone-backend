import { BRANCH_INVENTORY_SQL, DASHBOARD_PRODUCTS_SQL, STOCK_COUNTS_SQL } from '../../dashboardStock.sql.js'
import { tenantQuery } from '../../../config/db.js'

export async function getOverviewKpis(tenantId, { branchId = null } = {}) {
  const { rows } = await tenantQuery(
    tenantId,
    `
      SELECT
        (
          SELECT count(*)::int
          FROM categories
          WHERE tenant_id = $1
            AND parent_id IS NULL
            AND is_active = true
            AND ($2::uuid IS NULL OR branch_id = $2)
        ) AS "totalCategories",
        (
          SELECT count(*)::int
          FROM categories c
          WHERE c.tenant_id = $1
            AND c.parent_id IS NOT NULL
            AND c.is_active = true
            AND ($2::uuid IS NULL OR c.branch_id = $2)
            AND EXISTS (
              SELECT 1
              FROM categories p
              WHERE p.tenant_id = c.tenant_id
                AND p.id = c.parent_id
                AND p.is_active = true
            )
        ) AS "totalSubCategories",
        (
          SELECT count(*)::int ${DASHBOARD_PRODUCTS_SQL}
        ) AS "totalItems",
        (SELECT count(*)::int ${DASHBOARD_PRODUCTS_SQL} AND p.parent_id IS NOT NULL) AS "variantCount",
        stock.*,
        (
          SELECT count(*)::int FROM stock_requests sr
          JOIN products p ON p.id = sr.product_id AND p.tenant_id = sr.tenant_id
          WHERE sr.tenant_id = $1 AND sr.status = 'open'
            AND ($2::uuid IS NULL OR p.branch_id = $2)
            AND ($2::uuid IS NULL OR sr.branch_id IS NULL OR sr.branch_id = $2)
        ) AS "openBranchRequests",
        (
          SELECT count(*)::int FROM purchase_orders
          WHERE tenant_id = $1 AND status = 'pending'
            AND ($2::uuid IS NULL OR branch_id = $2)
        ) AS "purchaseOrdersAwaitingApproval",
        (
          SELECT count(*)::int FROM products
          WHERE tenant_id = $1 AND status = 'active' AND type IS DISTINCT FROM 'variant' AND daily_price_change = true
            AND (daily_price_updated_on IS NULL OR daily_price_updated_on < CURRENT_DATE)
            AND ($2::uuid IS NULL OR branch_id = $2)
        ) AS "priceReviewsPending"
      FROM (${STOCK_COUNTS_SQL}) stock
    `,
    [branchId || null],
  )
  const { rows: inventory } = await tenantQuery(tenantId, BRANCH_INVENTORY_SQL, [branchId ? [branchId] : null])
  const health = inventory.reduce((total, branch) => ({
    healthyStock: total.healthyStock + branch.healthyStock,
    criticalStock: total.criticalStock + branch.criticalStock,
    stockValue: total.stockValue + branch.valuation,
  }), { healthyStock: 0, criticalStock: 0, stockValue: 0 })
  return { ...rows[0], ...health }
}

// Stock status comes from products.quantity / reorder_point (same rule as Control).
// Branch requests are listed separately: their remaining_quantity is the amount asked for, not stock on hand.
export async function listStockAlerts(tenantId, { page = 1, limit = 8, branchId = null, allAlerts } = {}) {
  const fullList = allAlerts === '1'
  const safePage = Math.max(1, Number(page) || 1)
  const safeLimit = Math.min(50, Math.max(1, Number(limit) || 8))
  const offset = (safePage - 1) * safeLimit

  const { rows } = await tenantQuery(
    tenantId,
    `
      WITH product_alerts AS (
        SELECT
          p.id,
          concat_ws(' · ', p.name, NULLIF(p.variant_label, '')) AS name,
          p.reorder_point AS "reorderPoint",
          p.display_id AS "productDisplayId",
          p.image_url AS "imageUrl",
          p.quantity AS "remainingNumber",
          CASE WHEN p.quantity <= 0 THEN 'out' ELSE 'low' END AS status,
          CASE WHEN p.quantity <= 0 THEN 2
               WHEN p.quantity <= GREATEST(p.reorder_point * 0.25, 1) THEN 0
               ELSE 1 END AS severity_rank,
          'stock' AS source,
          NULL::timestamptz AS "createdAt"
        ${DASHBOARD_PRODUCTS_SQL}
          AND (p.quantity <= 0 OR p.quantity <= p.reorder_point)
      ),
      request_alerts AS (
        SELECT
          sr.id,
          concat_ws(' · ', p.name, NULLIF(p.variant_label, '')) AS name,
          p.reorder_point AS "reorderPoint",
          p.display_id AS "productDisplayId",
          p.image_url AS "imageUrl",
          sr.remaining_quantity AS "remainingNumber",
          CASE
            WHEN p.quantity <= 0 THEN 'out'
            WHEN p.quantity <= p.reorder_point THEN 'low'
            ELSE 'in'
          END AS status,
          CASE WHEN p.quantity <= 0 THEN 0 ELSE 2 END AS severity_rank,
          'branch_request' AS source,
          sr.created_at AS "createdAt"
        FROM stock_requests sr
        JOIN products p ON p.id = sr.product_id AND p.tenant_id = sr.tenant_id
        WHERE sr.tenant_id = $1
          AND sr.status = 'open'
          AND ($2::uuid IS NULL OR p.branch_id = $2)
          AND ($2::uuid IS NULL OR sr.branch_id IS NULL OR sr.branch_id = $2)
      ),
      all_alerts AS (
        SELECT * FROM product_alerts
        UNION ALL
        SELECT * FROM request_alerts
      )
      SELECT
        id, name, "imageUrl", "reorderPoint", "productDisplayId", "remainingNumber", status, source,
        count(*) OVER()::int AS "_total"
      FROM all_alerts
      ORDER BY (source = 'branch_request') DESC, severity_rank, "createdAt", name, id
      LIMIT $3 OFFSET $4
    `,
    [branchId || null, fullList ? null : safeLimit, fullList ? 0 : offset],
  )

  const total = rows[0]?._total || 0
  const items = rows.map(({ _total, ...item }) => item)
  return { items, total, page: fullList ? 1 : safePage, limit: fullList ? total || safeLimit : safeLimit }
}

export async function listStockOutGraph(tenantId, { from, to, branchId = null } = {}) {
  const { rows } = await tenantQuery(
    tenantId,
    `
      WITH outbound AS (
        SELECT p.id, concat_ws(' · ', p.name, NULLIF(p.variant_label, '')) AS name,
               CASE WHEN $2::date < $3::date THEN $2::date ELSE l.created_at::date END AS day,
               sum(abs(l.quantity)) AS quantity
        FROM inventory_ledger l
        JOIN products p ON p.id = l.product_id AND p.tenant_id = l.tenant_id
        WHERE l.tenant_id = $1 AND l.movement_type IN ('out', 'damaged', 'expired')
          AND ($2::date IS NULL OR l.created_at::date >= $2::date)
          AND ($3::date IS NULL OR l.created_at::date <= $3::date)
          AND ($4::uuid IS NULL OR p.branch_id = $4)
        GROUP BY p.id, 3
      ), ranked AS (
        SELECT *, sum(quantity) OVER (PARTITION BY day) AS "dayTotal",
          row_number() OVER (PARTITION BY day ORDER BY quantity DESC, id) AS position
        FROM outbound WHERE quantity > 0
      )
      SELECT id, name, to_char(day, 'YYYY-MM-DD') AS day, quantity, "dayTotal"
      FROM ranked WHERE position <= 10 ORDER BY day, position
    `,
    [from || null, to || null, branchId || null],
  )
  return rows
}

// Live branch queues are independent of the ledger date. Keep these reads on one connection.
export async function getDashboardPanels(tenantId, { branchId = null, from, to }) {
  const { rows } = await tenantQuery(tenantId, `
    WITH depleted AS (
      SELECT p.id, p.name, p.variant_label, p.image_url, p.display_id, p.item_code, p.quantity
      ${DASHBOARD_PRODUCTS_SQL} AND p.quantity <= 0
    ), history AS (
      -- Undo stock movements newest first. A positive prior balance marks a stockout.
      SELECT l.product_id, l.created_at,
        p.quantity - sum(CASE
          WHEN l.movement_type IN ('in', 'adjustment', 'other') THEN l.quantity
          WHEN l.movement_type IN ('out', 'damaged', 'expired') THEN -abs(l.quantity)
          ELSE 0
        END) OVER (
          PARTITION BY l.product_id ORDER BY l.created_at DESC
          RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
        ) AS prior_quantity
      FROM inventory_ledger l
      JOIN depleted p ON p.id = l.product_id
      WHERE l.tenant_id = $1
    ), stockouts AS (
      SELECT product_id, max(created_at) AS out_since
      FROM history WHERE prior_quantity > 0 GROUP BY product_id
    ), orders AS (
      SELECT id, display_id, order_number, status, created_at
      FROM purchase_orders
      WHERE tenant_id = $1 AND ($2::uuid IS NULL OR branch_id = $2)
    )
    SELECT
      ARRAY(
        SELECT json_build_object('id', p.id, 'name', p.name, 'variant', p.variant_label,
          'imageUrl', p.image_url, 'productDisplayId', p.display_id, 'outSince', s.out_since,
          'code', COALESCE(p.item_code, p.display_id), 'quantity', p.quantity)
        FROM depleted p LEFT JOIN stockouts s ON s.product_id = p.id
        ORDER BY p.quantity, p.name, p.id
      ) AS "outItems",
      ARRAY(
        SELECT json_build_object('id', l.id, 'name', p.name, 'variant', p.variant_label,
          'type', l.movement_type, 'source', l.control_source, 'quantity', l.quantity,
          'scale', l.scale, 'createdAt', l.created_at)
        FROM inventory_ledger l
        JOIN products p ON p.tenant_id = l.tenant_id AND p.id = l.product_id
        WHERE l.tenant_id = $1 AND ($2::uuid IS NULL OR p.branch_id = $2)
          AND ($3::date IS NULL OR l.created_at::date >= $3::date)
          AND ($4::date IS NULL OR l.created_at::date <= $4::date)
        ORDER BY l.created_at DESC, l.id LIMIT 8
      ) AS movements,
      (SELECT json_object_agg(status, n) FROM (
        SELECT status, count(*) AS n FROM orders GROUP BY status
      ) counts) AS "orderCounts",
      ARRAY(
        SELECT json_build_object('id', o.id, 'ref', COALESCE(o.display_id, o.order_number),
          'status', o.status, 'item', (
            SELECT concat_ws(' · ', p.name, NULLIF(p.variant_label, '')) || ' × ' || i.quantity
            FROM purchase_order_items i
            JOIN products p ON p.id = i.product_id AND p.tenant_id = i.tenant_id
            WHERE i.tenant_id = $1 AND i.purchase_order_id = o.id ORDER BY i.id LIMIT 1
          ))
        FROM orders o ORDER BY (o.status = 'pending') DESC, o.created_at DESC, o.id LIMIT 5
      ) AS orders,
      ARRAY(
        SELECT json_build_object('id', n.id, 'product', n.meta->>'productName',
          'additions', n.meta->'additions', 'read', n.is_read, 'createdAt', n.created_at,
          'manager', employee_display_identity(n.tenant_id, n.recipient_user_id)->>'fullName')
        FROM notifications n
        WHERE n.tenant_id = $1 AND n.type = 'custom_variant_catalog'
          AND ($2::uuid IS NULL OR n.meta->>'branchId' = ($2::uuid)::text)
        ORDER BY n.is_read, n.created_at DESC, n.id LIMIT 6
      ) AS variants
  `, [branchId, from || null, to || null])
  return rows[0]
}
