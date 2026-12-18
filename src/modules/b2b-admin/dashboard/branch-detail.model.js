import { reportingSales, reportableLine, reportLineSign } from '../../../utils/salesReporting.sql.js'
// One-branch view of the Admin dashboard.
// Everything here is scoped to one branch, except `average` on the daily chart,
// which is the average of all branches that sold on that day (dev notes, section 4).
import { tenantQuery } from '../../../config/db.js'
import { listManagerLeaveRequests } from '../../branch-manager/leaves/leaves.model.js'
import { salesProfit } from './dashboard.model.js'
import { LATEST_EVALUATION_SCORE_SQL } from '../../branch-manager/performance/performance.model.js'

const COUNTED_STATUSES = ['completed', 'partial_refund', 'refunded']
const TOP_PRODUCT_COUNT = 5
const TOP_EMPLOYEE_COUNT = 5

// Every date from `from` to `to` (inclusive), as YYYY-MM-DD.
function dateRange(from, to) {
  const days = []
  const cursor = new Date(`${from}T00:00:00Z`)
  const end = new Date(`${to}T00:00:00Z`)
  for (; cursor <= end; cursor.setUTCDate(cursor.getUTCDate() + 1)) {
    days.push(cursor.toISOString().slice(0, 10))
  }
  return days
}

// How many times each weekday (0 = Sunday) occurs in the range.
function weekdayCounts(days) {
  const counts = [0, 0, 0, 0, 0, 0, 0]
  for (const day of days) counts[new Date(`${day}T00:00:00Z`).getUTCDay()] += 1
  return counts
}

async function branchExists(tenantId, branchId) {
  const { rows } = await tenantQuery(
    tenantId,
    `SELECT id, name FROM branches WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
    [branchId],
  )
  return rows[0] || null
}

// Revenue per day: this branch, and the average of every branch that sold that day.
async function dailySeries(tenantId, { from, to, branchId, days }) {
  const { rows } = await tenantQuery(
    tenantId,
    `
      SELECT sold_at::date::text AS day, branch_id AS "branchId", sum(report_net)::numeric AS revenue
      FROM ${reportingSales} s
      WHERE tenant_id = $1
        AND status = ANY($2::text[])
        AND sold_at::date BETWEEN $3::date AND $4::date
      GROUP BY 1, 2
    `,
    [COUNTED_STATUSES, from, to],
  )

  const byDay = new Map(days.map((day) => [day, { branchRevenue: 0, branchTotals: [] }]))
  for (const row of rows) {
    const bucket = byDay.get(row.day)
    if (!bucket) continue
    const revenue = Number(row.revenue)
    bucket.branchTotals.push(revenue)
    if (row.branchId === branchId) bucket.branchRevenue = revenue
  }

  return days.map((day) => {
    const { branchRevenue, branchTotals } = byDay.get(day)
    const average = branchTotals.length
      ? branchTotals.reduce((sum, value) => sum + value, 0) / branchTotals.length
      : 0
    return { date: day, revenue: branchRevenue, average: Math.round(average) }
  })
}

// Average revenue and sales per (weekday, hour) square.
async function heatmap(tenantId, { from, to, branchId, weekdays }) {
  const { rows } = await tenantQuery(
    tenantId,
    `
      SELECT
        extract(dow FROM sold_at)::int AS weekday,
        extract(hour FROM sold_at)::int AS hour,
        COALESCE(sum(report_sale_count), 0)::int AS "saleCount",
        COALESCE(sum(report_net), 0)::numeric AS revenue
      FROM ${reportingSales} s
      WHERE tenant_id = $1
        AND branch_id = $2
        AND status = ANY($3::text[])
        AND sold_at::date BETWEEN $4::date AND $5::date
      GROUP BY 1, 2
    `,
    [branchId, COUNTED_STATUSES, from, to],
  )

  return rows.map((row) => {
    const occurrences = weekdays[row.weekday] || 1
    return {
      weekday: row.weekday,
      hour: row.hour,
      avgRevenue: Math.round(Number(row.revenue) / occurrences),
      avgSales: Math.round((row.saleCount / occurrences) * 10) / 10,
    }
  })
}

// Items sold per cashier (the sale's staff), best first. Items are sale_items quantities, exchanges excluded.
async function cashierShares(tenantId, { from, to, branchId }) {
  const filters = `
    s.tenant_id = $1
    AND s.branch_id = $2
    AND s.status = ANY($3::text[])
    AND s.sold_at::date BETWEEN $4::date AND $5::date
    AND s.staff_id IS NOT NULL
  `
  const params = [branchId, COUNTED_STATUSES, from, to]

  const { rows: salesRows } = await tenantQuery(
    tenantId,
    `
      SELECT s.staff_id AS "staffId", COALESCE(sum(s.report_sale_count), 0)::int AS "saleCount", COALESCE(sum(s.report_net), 0)::float8 AS revenue
      FROM ${reportingSales} s
      WHERE ${filters}
      GROUP BY s.staff_id
    `,
    params,
  )
  if (!salesRows.length) return []

  const { rows: itemRows } = await tenantQuery(
    tenantId,
    `
      SELECT s.staff_id AS "staffId", COALESCE(sum(${reportLineSign} * si.quantity), 0)::float8 AS items
      FROM sale_items si
      JOIN sales s ON s.id = si.sale_id AND s.tenant_id = si.tenant_id
      WHERE ${filters} AND ${reportableLine}
      GROUP BY s.staff_id
    `,
    params,
  )
  const itemsByStaff = new Map(itemRows.map((r) => [r.staffId, Number(r.items)]))

  const staffIds = salesRows.map((r) => r.staffId)
  const { rows: identityRows } = await tenantQuery(
    tenantId,
    `SELECT s.id AS "staffId", employee_display_identity(s.tenant_id, NULL, s.id) AS identity
     FROM staff s WHERE s.tenant_id = $1 AND s.id = ANY($2::uuid[])`,
    [staffIds],
  )
  const identities = new Map(identityRows.map((r) => [r.staffId, r.identity]))

  const cashiers = salesRows.map((row) => {
    const identity = identities.get(row.staffId) || {}
    return {
      staffId: row.staffId,
      employeeId: identity.employeeId ?? null,
      fullName: identity.fullName ?? 'Unknown cashier',
      imageUrl: identity.imageUrl ?? null,
      designation: identity.designation ?? null,
      itemCount: itemsByStaff.get(row.staffId) ?? 0,
      saleCount: row.saleCount,
      revenue: Number(row.revenue),
    }
  })
  const totalItems = cashiers.reduce((sum, c) => sum + c.itemCount, 0)
  return cashiers
    .map((c) => ({ ...c, sharePct: totalItems > 0 ? Math.round((c.itemCount / totalItems) * 1000) / 10 : 0 }))
    .sort((a, b) => b.itemCount - a.itemCount || b.revenue - a.revenue)
}

// Every product sold at this branch, best seller first. Caller slices top and lowest.
async function productSales(tenantId, { from, to, branchId }) {
  const { rows } = await tenantQuery(
    tenantId,
    `
      SELECT
        p.id AS "productId",
        p.name AS "productName",
        sum(${reportLineSign} * si.quantity)::numeric AS units,
        sum(${reportLineSign} * si.line_total)::numeric AS revenue
      FROM sale_items si
      JOIN sales s ON s.id = si.sale_id AND s.tenant_id = si.tenant_id
      JOIN products p ON p.id = si.product_id AND p.tenant_id = si.tenant_id
      WHERE si.tenant_id = $1
        AND s.branch_id = $2
        AND s.status = ANY($3::text[])
        AND ${reportableLine}
        AND s.sold_at::date BETWEEN $4::date AND $5::date
      GROUP BY p.id, p.name
      ORDER BY revenue DESC, units DESC
    `,
    [branchId, COUNTED_STATUSES, from, to],
  )
  return rows.map((row) => ({
    productId: row.productId,
    productName: row.productName,
    units: Number(row.units),
    revenue: Number(row.revenue),
  }))
}

function topAndLowest(products) {
  const top = products.slice(0, TOP_PRODUCT_COUNT)
  const topIds = new Set(top.map((p) => p.productId))
  const lowest = products.slice(-TOP_PRODUCT_COUNT).reverse().filter((p) => !topIds.has(p.productId))
  return { top, lowest }
}

// Top 5 staff of this branch by performance score for the selected range.
// Score = latest evaluation dated inside [from, to]. Staff with no evaluation in the range are not ranked.
// companyRank / companyTotal are over the same set: all company staff with an evaluation in the range.
// Ties: more revenue handled in the range first, then name.
export async function topEmployees(tenantId, { from, to, branchIds = null }) {
  const { rows } = await tenantQuery(
    tenantId,
    `
      WITH scored AS (
        SELECT
          s.id,
          s.branch_id AS "branchId",
          b.name AS "branchName",
          u.full_name AS "name",
          s.image_url AS "imageUrl",
          d.name AS "designation",
          ev.total_score AS "score",
          (
            SELECT COALESCE(sum(x.report_net), 0)::numeric
            FROM ${reportingSales} x
            WHERE x.tenant_id = s.tenant_id
              AND x.staff_id = s.id
              AND x.status = ANY($3::text[])
              AND x.sold_at::date BETWEEN $4::date AND $5::date
          ) AS "revenue"
        FROM staff s
        JOIN users u ON u.id = s.user_id AND u.tenant_id = s.tenant_id
        JOIN branches b ON b.id = s.branch_id AND b.tenant_id = s.tenant_id
        LEFT JOIN designations d ON d.id = s.designation_id AND d.tenant_id = s.tenant_id
        JOIN LATERAL (
          SELECT pe.total_score
          FROM performance_evaluations pe
          WHERE pe.tenant_id = s.tenant_id
            AND pe.staff_id = s.id
            AND pe.scored_at::date BETWEEN $4::date AND $5::date
          ORDER BY pe.scored_at DESC, pe.id DESC
          LIMIT 1
        ) ev ON true
        WHERE s.tenant_id = $1
      ),
      ranked AS (
        SELECT *,
          rank() OVER (ORDER BY "score" DESC) AS "companyRank",
          count(*) OVER () AS "companyTotal"
        FROM scored
      )
      SELECT * FROM ranked
      WHERE ($2::uuid[] IS NULL OR "branchId" = ANY($2::uuid[]))
      ORDER BY "score" DESC, "revenue" DESC, "name" ASC
      LIMIT $6
    `,
    [branchIds, COUNTED_STATUSES, from, to, TOP_EMPLOYEE_COUNT],
  )
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    branchName: row.branchName,
    imageUrl: row.imageUrl,
    designation: row.designation,
    score: Math.round(Number(row.score) || 0),
    revenue: Number(row.revenue),
    companyRank: Number(row.companyRank),
    companyTotal: Number(row.companyTotal),
  }))
}

// Company margin for the range, same definition as the monthly overview:
// Compare net transaction revenue with item-level profit based on catalog cost.
async function companyMarginPct(tenantId, { from, to }) {
  const [{ rows }, profit] = await Promise.all([
    tenantQuery(
      tenantId,
      `
        SELECT COALESCE(sum(report_net), 0)::float8 AS revenue
        FROM ${reportingSales} s
        WHERE tenant_id = $1
          AND status = ANY($2::text[])
          AND sold_at::date BETWEEN $3::date AND $4::date
      `,
      [COUNTED_STATUSES, from, to],
    ),
    salesProfit(tenantId, { from, to, branchIds: null }),
  ])
  const revenue = Number(rows[0]?.revenue) || 0
  return revenue > 0 ? Math.round((profit.profit / revenue) * 1000) / 10 : null
}

const PENDING_LIST_LIMIT = 5

// pg returns DATE columns as local-midnight Date objects; send plain YYYY-MM-DD instead.
export function toDateOnly(value) {
  if (!(value instanceof Date)) return value ? String(value).slice(0, 10) : null
  const pad = (n) => String(n).padStart(2, '0')
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`
}

// Pending leave requests from this branch's manager, plus the company-wide pending count.
async function pendingLeaves(tenantId, branchId) {
  const [branchRows, allRows] = await Promise.all([
    listManagerLeaveRequests(tenantId, { branchId, status: 'pending' }),
    listManagerLeaveRequests(tenantId, { status: 'pending' }),
  ])
  // Latest requests first (by when they were submitted), at most PENDING_LIST_LIMIT shown.
  const latest = [...branchRows].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
  return {
    items: latest.slice(0, PENDING_LIST_LIMIT).map((row) => ({
      id: row.id,
      display_id: row.display_id,
      status: row.status,
      employee: row.employee,
      createdAt: row.createdAt,
      branchName: row.branchName,
      branchLocation: row.branchLocation,
      managerName: row.managerName,
      managerImageUrl: row.managerImageUrl,
      startDate: toDateOnly(row.startDate),
      endDate: toDateOnly(row.endDate),
      dayCount: Number(row.dayCount),
      reason: row.reason,
    })),
    total: branchRows.length,
    companyPendingCount: allRows.length,
  }
}

// Throws { status: 404 } when the branch is not in this company.
export async function getBranchDetail(tenantId, { branchId, from, to }) {
  const branch = await branchExists(tenantId, branchId)
  if (!branch) {
    const err = new Error('Branch not found in this company')
    err.status = 404
    throw err
  }

  const days = dateRange(from, to)
  const weekdays = weekdayCounts(days)
  const [daily, heat, cashiers, products, employees, leaves, companyMargin] = await Promise.all([
    dailySeries(tenantId, { from, to, branchId, days }),
    heatmap(tenantId, { from, to, branchId, weekdays }),
    cashierShares(tenantId, { from, to, branchId }),
    productSales(tenantId, { from, to, branchId }),
    topEmployees(tenantId, { from, to, branchIds: [branchId] }),
    pendingLeaves(tenantId, branchId),
    companyMarginPct(tenantId, { from, to }),
  ])

  return {
    branch: { id: branch.id, name: branch.name },
    range: { from, to },
    daily,
    heatmap: heat,
    cashiers,
    products: topAndLowest(products),
    employees,
    // Company margin for the same range, shown under this branch's margin (dev notes, section 2).
    companyMarginPct: companyMargin,
    pendingLeaves: leaves,
  }
}
