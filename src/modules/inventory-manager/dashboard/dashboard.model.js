import { bundleCapacity } from '../bundleCapacity.sql.js'
import {
  ACTIVE_SKU,
  BRANCH_INVENTORY_SQL,
  DASHBOARD_PRODUCTS_SQL,
  STOCK_COUNTS_SQL,
} from '../../dashboardStock.sql.js'
import { tenantQuery, tenantClientQuery, withTransaction } from '../../../config/db.js'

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
  const { rows: inventory } = await tenantQuery(tenantId, BRANCH_INVENTORY_SQL, [
    branchId ? [branchId] : null,
  ])
  const health = inventory.reduce(
    (total, branch) => ({
      healthyStock: total.healthyStock + branch.healthyStock,
      criticalStock: total.criticalStock + branch.criticalStock,
      stockValue: total.stockValue + branch.valuation,
    }),
    { healthyStock: 0, criticalStock: 0, stockValue: 0 },
  )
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
export function summarizeLosses(losses, today) {
  const weeks = Array.from({ length: Math.ceil(Number(today.slice(-2)) / 7) }, () => ({
    damaged: 0,
    expired: 0,
  }))
  const totals = { damaged: 0, expired: 0 }
  const leaders = []
  for (const type of Object.keys(totals)) {
    const items = new Map()
    for (const entry of losses) {
      if (entry.type !== type) continue
      const { id, name, day, units } = entry
      weeks[Math.floor((day - 1) / 7)][type] += units
      totals[type] += units
      items.set(id, { name, units: (items.get(id)?.units || 0) + units })
    }
    const top = [...items.values()].sort((a, b) => b.units - a.units)[0]
    if (top) leaders.push({ ...top, type })
  }
  return { weeks, lossTotals: totals, leaders }
}

// Only these server-defined queries and keys are interpolated. Values stay bound.
const dashboardQueries = {
  summary: `
      SELECT count(*)::int AS "totalItems",count(p.parent_id)::int AS "variantCount",
        count(*) FILTER(WHERE quantity<=0)::int AS "outOfStock",
        (SELECT count(*)::int FROM products p
          ${bundleCapacity}
          WHERE p.tenant_id=$1 AND p.branch_id=$2 AND p.status='active'
            AND p.type='bundle' AND coalesce(parts.capacity,0)<=0
        ) AS "unavailableBundles",
        count(*) FILTER(WHERE quantity>0 AND quantity<=reorder_point)::int AS "lowStock",
        count(*) FILTER(WHERE quantity<=0 AND p.id IN (
          SELECT i.product_id FROM sales s JOIN sale_items i ON i.tenant_id=s.tenant_id AND i.sale_id=s.id
          WHERE s.tenant_id=$1 AND s.branch_id=$2 AND s.status IN ('completed','partial_refund')
            AND NOT i.is_exchange AND s.sold_at>=CURRENT_DATE-13 AND s.sold_at<=now()
          GROUP BY i.product_id HAVING sum(i.quantity)>=1
        ))::int AS "stillSelling"
      FROM products p WHERE p.tenant_id=$1 AND p.branch_id=$2 AND ${ACTIVE_SKU}`,
  attention: `
      WITH attention AS (
        SELECT p.id,p.name,p.image_url AS "imageUrl",p.variant_label AS variant,p.quantity,p.reorder_point AS threshold,
          coalesce(p.display_id,p.item_code) AS code,c.name AS category
        FROM products p LEFT JOIN categories c ON c.id=p.category_id AND c.tenant_id=p.tenant_id
        WHERE p.tenant_id=$1 AND p.branch_id=$2 AND ${ACTIVE_SKU}
          AND (p.quantity<=0 OR p.quantity<=p.reorder_point)
      ), history AS (
        SELECT l.product_id,l.created_at,p.quantity-sum(CASE
          WHEN l.movement_type IN ('in','adjustment','other') THEN l.quantity
          WHEN l.movement_type IN ('out','damaged','expired') THEN -abs(l.quantity) ELSE 0 END)
          OVER (PARTITION BY l.product_id ORDER BY l.created_at DESC) AS prior
        FROM inventory_ledger l JOIN attention p ON p.id=l.product_id
        WHERE l.tenant_id=$1 AND p.quantity<=0
      ), ranked AS (
        SELECT a.*,h.out_since AS "outSince",row_number() OVER (
          PARTITION BY a.quantity<=0 ORDER BY h.out_since DESC NULLS LAST,
          CASE WHEN a.quantity>0 THEN a.quantity::numeric/nullif(a.threshold,0) END,a.name,a.id) AS rank
        FROM attention a LEFT JOIN (
          SELECT product_id,max(created_at) AS out_since FROM history WHERE prior>0 GROUP BY product_id
        ) h ON h.product_id=a.id
      )
      SELECT r.*, (SELECT nullif(sum(greatest(i.quantity-coalesce(i.received_quantity,0),0)),0)
        FROM purchase_order_items i JOIN purchase_orders o ON o.tenant_id=i.tenant_id AND o.id=i.purchase_order_id
        WHERE o.tenant_id=$1 AND o.branch_id=$2 AND i.product_id=r.id
          AND o.status IN ('pending','approved','partially_received')) AS requested
      FROM ranked r WHERE r.rank<=4 ORDER BY rank`,
  orders: `
      WITH recent AS (
        SELECT o.*,CASE WHEN status='partially_received' THEN 'approved' ELSE status END AS bucket
        FROM purchase_orders o WHERE tenant_id=$1 AND branch_id=$2
          AND created_at>=CURRENT_DATE-13 AND created_at<=now()
          AND status IN ('pending','approved','partially_received','received','rejected')
      ), ranked AS (
        SELECT *,count(*) OVER(PARTITION BY bucket)::int AS total,
          row_number() OVER(PARTITION BY bucket ORDER BY created_at DESC,id) AS position FROM recent
      )
      SELECT o.id,coalesce(o.display_id,o.order_number) AS ref,o.created_at AS "createdAt",
        o.status,o.bucket,o.total,lines.*
      FROM ranked o CROSS JOIN LATERAL (
        SELECT string_agg(concat_ws(' · ',p.name,nullif(p.variant_label,'')) || ' × ' ||
          to_char(i.quantity,'FM999,999,999,999,990'),', ' ORDER BY i.id) AS item,
          sum(i.quantity) AS quantity,sum(coalesce(i.received_quantity,0)) AS received
        FROM purchase_order_items i JOIN products p ON p.tenant_id=i.tenant_id AND p.id=i.product_id
        WHERE i.tenant_id=$1 AND i.purchase_order_id=o.id
      ) lines WHERE o.position<=3 ORDER BY o.created_at DESC,o.id`,
  tasks: `
      SELECT (SELECT count(DISTINCT product_id)::int FROM pos_price_changes
        WHERE tenant_id=$1 AND branch_id=$2 AND status='pending') AS "priceChanges",
        (SELECT count(*)::int FROM products p WHERE p.tenant_id=$1 AND p.branch_id=$2 AND ${ACTIVE_SKU}
          AND daily_price_change AND (daily_price_updated_on IS NULL OR daily_price_updated_on<CURRENT_DATE)) AS "dailyCount",
        (SELECT count(*)::int FROM products p WHERE p.tenant_id=$1 AND p.branch_id=$2 AND ${ACTIVE_SKU}
          AND (quantity<=0 OR quantity<=reorder_point)) AS "thresholdCount",
        ARRAY(SELECT json_build_object('id',o.id,'ref',coalesce(o.display_id,o.order_number),
          'item',string_agg(p.name,', ' ORDER BY p.name),'remaining',sum(i.quantity-coalesce(i.received_quantity,0)))
          FROM purchase_orders o JOIN purchase_order_items i ON i.tenant_id=o.tenant_id AND i.purchase_order_id=o.id
          JOIN products p ON p.id=i.product_id AND p.tenant_id=i.tenant_id
          WHERE o.tenant_id=$1 AND o.branch_id=$2 AND o.status IN ('approved','partially_received')
          GROUP BY o.id HAVING sum(i.quantity)>sum(coalesce(i.received_quantity,0))
            AND coalesce(o.approved_at,o.created_at)::date<=CURRENT_DATE-
              CASE WHEN sum(coalesce(i.received_quantity,0))>0 THEN 7 ELSE 5 END
          ORDER BY o.created_at) AS "followUps"`,
  losses: `
      SELECT p.id,concat_ws(' · ',p.name,nullif(p.variant_label,'')) AS name,
        extract(day FROM l.created_at)::int AS day,l.movement_type AS type,sum(abs(l.quantity))::float8 AS units
      FROM inventory_ledger l JOIN products p ON p.tenant_id=l.tenant_id AND p.id=l.product_id
      WHERE l.tenant_id=$1 AND p.branch_id=$2 AND l.movement_type IN ('damaged','expired')
        AND l.created_at>=date_trunc('month',now()) AND l.created_at<=now()
      GROUP BY p.id,l.movement_type,extract(day FROM l.created_at) ORDER BY day DESC,p.name`,
  movements: `
      WITH events AS NOT MATERIALIZED (
        SELECT l.id,l.created_at AS stamp,p.name,p.variant_label AS variant,p.scale,
          p.image_url,coalesce(p.display_id,p.item_code) AS item_code,l.created_by AS actor,
          l.reason AS reference,CASE WHEN l.control_source='adjustment' OR l.movement_type IN ('out','other')
            THEN 'adjustment' ELSE l.movement_type END AS type,
          CASE WHEN l.movement_type IN ('out','damaged','expired') THEN -abs(l.quantity) ELSE l.quantity END AS quantity
        FROM inventory_ledger l JOIN products p ON p.id=l.product_id AND p.tenant_id=l.tenant_id
        WHERE l.tenant_id=$1 AND p.branch_id=$2 AND l.movement_type IN ('in','adjustment','damaged','expired','other','out')
          AND l.created_at<=now() AND (l.movement_type<>'out' OR l.control_source='adjustment')
        UNION ALL
        SELECT i.id,s.sold_at,p.name,p.variant_label,p.scale,p.image_url,coalesce(p.display_id,p.item_code),
          st.user_id,coalesce(c.name,s.sale_number),'sold',-abs(i.quantity)
        FROM sales s JOIN sale_items i ON i.tenant_id=s.tenant_id AND i.sale_id=s.id
        JOIN products p ON p.tenant_id=i.tenant_id AND p.id=i.product_id
        LEFT JOIN staff st ON st.tenant_id=s.tenant_id AND st.id=s.staff_id
        LEFT JOIN pos_counters c ON c.tenant_id=s.tenant_id AND c.id=s.counter_id
        WHERE s.tenant_id=$1 AND s.branch_id=$2 AND s.status IN ('completed','partial_refund')
          AND NOT i.is_exchange AND s.sold_at<=now()
      )
      SELECT json_build_object('incoming',sum(quantity) FILTER(WHERE type='in'),
        'sold',-sum(quantity) FILTER(WHERE type='sold'),'adjusted',sum(quantity) FILTER(WHERE type='adjustment')) AS totals,
        ARRAY(SELECT json_build_object('id',id,'name',name,'variant',variant,'type',type,'scale',scale,
          'imageUrl',image_url,'productDisplayId',item_code,'quantity',quantity,'createdAt',stamp,'reference',reference,
          'employee',employee_display_identity($1,actor)->>'fullName')
          FROM events ORDER BY stamp DESC,id LIMIT 4) AS movements
      FROM events WHERE stamp>=CURRENT_DATE`,
  notifications: `
      SELECT id,type,title,body,meta,entity_id AS "entityId",is_read AS "isRead",link_path AS "linkPath",
        created_at AS "createdAt",count(*) FILTER(WHERE NOT is_read) OVER()::int AS unread
      FROM notifications WHERE tenant_id=$1 AND recipient_user_id=$3
        AND (meta->>'branchId' IS NULL OR meta->>'branchId'=($2::uuid)::text)
      ORDER BY created_at DESC,id LIMIT 8`,
}

const clockSql = 'CURRENT_DATE::text AS today, now() AS generated_at'
const dashboardSql = 'SELECT ' + clockSql + ', ' + Object.entries(dashboardQueries)
  .map(([key, sql]) => `ARRAY(SELECT row_to_json(widget_row) FROM (${sql}) widget_row) AS "${key}"`)
  .join(', ')

async function readWidgets(client, tenantId, branchId, userId, errors) {
  // One statement provides a consistent snapshot. Only isolate widgets on failure.
  await client.query('SAVEPOINT dashboard')
  try {
    const { rows } = await tenantClientQuery(client, tenantId, dashboardSql, [branchId, userId])
    return rows[0]
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT dashboard')
    console.error('Inventory dashboard batch failed', error.code, error.message)
  }
  const {rows: [data]} = await client.query('SELECT ' + clockSql)
  for (const [key, sql] of Object.entries(dashboardQueries)) {
    await client.query('SAVEPOINT widget')
    try {
      const args = key === 'notifications' ? [branchId, userId] : [branchId]
      data[key] = (await tenantClientQuery(client, tenantId, sql, args)).rows
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT widget')
      console.error('Inventory dashboard', key, error.code, error.message)
      errors[key] = 'Unable to load this section.'
      data[key] = []
    } finally {
      await client.query('RELEASE SAVEPOINT widget')
    }
  }
  return data
}

export async function getDashboardPanels(tenantId, branchId, userId) {
  if (!branchId || !userId) throw Object.assign(new Error('Branch assignment required'), { status: 403 })
  let response
  await withTransaction(async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
    const zone = process.env.SHOP_TIME_ZONE || 'Asia/Karachi'
    await client.query("SELECT set_config('TimeZone',$1,true)", [zone])
    const errors = {}
    const data = await readWidgets(client, tenantId, branchId, userId, errors)
    const panels = { today: data.today, timeZone: zone, errors }
    const [kpis = {}] = data.summary

    panels.unavailableBundles = kpis.unavailableBundles
    panels.stillSelling = kpis.stillSelling
    const ranked = data.attention
    panels.lowItems = ranked.filter((r) => r.quantity > 0)
    panels.outItems = ranked.filter((r) => r.quantity <= 0)

    const orders = data.orders
    panels.orders = orders
    panels.orderCounts = Object.fromEntries(orders.map((o) => [o.bucket, o.total]))
    const [tasks] = data.tasks
    Object.assign(panels, tasks)
    panels.taskCount = tasks
      ? [tasks.priceChanges, tasks.dailyCount, tasks.thresholdCount].filter(Boolean).length +
        tasks.followUps.length
      : 0
    const losses = data.losses
    panels.hasLosses = losses.length > 0
    Object.assign(panels, summarizeLosses(losses, data.today))
    const [activity] = data.movements
    Object.assign(panels, activity)

    const inbox = data.notifications
    panels.notifications = { items: inbox, unreadCount: inbox[0]?.unread || 0 }
    response = { generated_at: data.generated_at, kpis, panels }
  })
  return response
}
