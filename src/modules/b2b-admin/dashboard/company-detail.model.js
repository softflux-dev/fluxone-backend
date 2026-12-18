import { reportingSales, reportableLine, reportLineSign } from '../../../utils/salesReporting.sql.js'
// All-branches view extras (dev notes, all-branches sections 3–6):
// daily revenue per branch, top 5 / lowest 5 products split by branch, top 5 employees, leave requests waiting.
// branchIds = null means every branch in the company.
import { tenantQuery } from '../../../config/db.js'
import { listManagerLeaveRequests } from '../../branch-manager/leaves/leaves.model.js'
import { topEmployees, toDateOnly } from './branch-detail.model.js'

const COUNTED_STATUSES = ['completed', 'partial_refund', 'refunded']
const TOP_PRODUCT_COUNT = 5
const ATTENTION_LIMIT = 5

function dateRange(from, to) {
  const days = []
  const cursor = new Date(`${from}T00:00:00Z`)
  const end = new Date(`${to}T00:00:00Z`)
  for (; cursor <= end; cursor.setUTCDate(cursor.getUTCDate() + 1)) {
    days.push(cursor.toISOString().slice(0, 10))
  }
  return days
}

// Revenue per day per branch, plus per-branch totals (sorted by revenue) for the legend.
async function dailyByBranch(tenantId, { from, to, branchIds }) {
  const { rows } = await tenantQuery(
    tenantId,
    `
      SELECT
        s.sold_at::date::text AS day,
        s.branch_id AS "branchId",
        b.name AS "branchName",
        COALESCE(sum(s.report_sale_count), 0)::int AS "saleCount",
        COALESCE(sum(s.report_net), 0)::float8 AS revenue
      FROM ${reportingSales} s
      JOIN branches b ON b.id = s.branch_id AND b.tenant_id = s.tenant_id
      WHERE s.tenant_id = $1
        AND s.status = ANY($2::text[])
        AND s.sold_at::date BETWEEN $3::date AND $4::date
        AND ($5::uuid[] IS NULL OR s.branch_id = ANY($5::uuid[]))
      GROUP BY 1, 2, 3
    `,
    [COUNTED_STATUSES, from, to, branchIds],
  )

  const branches = new Map()
  const byDay = new Map(dateRange(from, to).map((day) => [day, {}]))
  for (const row of rows) {
    const revenue = Number(row.revenue)
    const entry = branches.get(row.branchId) || {
      id: row.branchId,
      name: row.branchName,
      revenue: 0,
      saleCount: 0,
    }
    entry.revenue += revenue
    entry.saleCount += row.saleCount
    branches.set(row.branchId, entry)
    byDay.get(row.day)[row.branchId] = revenue
  }

  return {
    branches: [...branches.values()].sort((a, b) => b.revenue - a.revenue),
    days: [...byDay.entries()].map(([date, perBranch]) => ({
      date,
      total: Object.values(perBranch).reduce((sum, value) => sum + value, 0),
      byBranch: perBranch,
    })),
  }
}

// Every product sold in the range, split by branch. Caller takes top and lowest.
async function productsByBranch(tenantId, { from, to, branchIds }) {
  const { rows } = await tenantQuery(
    tenantId,
    `
      SELECT
        p.id AS "productId",
        p.name AS "productName",
        s.branch_id AS "branchId",
        b.name AS "branchName",
        sum(${reportLineSign} * si.quantity)::float8 AS units,
        sum(${reportLineSign} * si.line_total)::float8 AS revenue
      FROM sale_items si
      JOIN sales s ON s.id = si.sale_id AND s.tenant_id = si.tenant_id
      JOIN products p ON p.id = si.product_id AND p.tenant_id = si.tenant_id
      JOIN branches b ON b.id = s.branch_id AND b.tenant_id = s.tenant_id
      WHERE si.tenant_id = $1
        AND s.status = ANY($2::text[])
        AND ${reportableLine}
        AND s.sold_at::date BETWEEN $3::date AND $4::date
        AND ($5::uuid[] IS NULL OR s.branch_id = ANY($5::uuid[]))
      GROUP BY p.id, p.name, s.branch_id, b.name
    `,
    [COUNTED_STATUSES, from, to, branchIds],
  )

  const products = new Map()
  for (const row of rows) {
    const product = products.get(row.productId) || {
      productId: row.productId,
      productName: row.productName,
      units: 0,
      revenue: 0,
      branches: [],
    }
    product.units += Number(row.units)
    product.revenue += Number(row.revenue)
    product.branches.push({
      branchId: row.branchId,
      branchName: row.branchName,
      units: Number(row.units),
      revenue: Number(row.revenue),
    })
    products.set(row.productId, product)
  }

  const sorted = [...products.values()].sort((a, b) => b.revenue - a.revenue)
  const top = sorted.slice(0, TOP_PRODUCT_COUNT)
  const totals = sorted.reduce((sum, p) => ({ units: sum.units + p.units, revenue: sum.revenue + p.revenue }), { units: 0, revenue: 0 })
  const topTotals = top.reduce((sum, p) => ({ units: sum.units + p.units, revenue: sum.revenue + p.revenue }), { units: 0, revenue: 0 })
  const topIds = new Set(top.map((p) => p.productId))
  const lowest = sorted
    .slice(-TOP_PRODUCT_COUNT)
    .reverse()
    .filter((p) => !topIds.has(p.productId))
  return { top, lowest, totals, topTotals }
}

// Leave requests waiting for the Admin, soonest first. branchIds filters the list; the count covers the company.
async function pendingLeaves(tenantId, branchIds) {
  const rows = await listManagerLeaveRequests(tenantId, { status: 'pending' })
  const scoped = branchIds ? rows.filter((r) => branchIds.includes(r.branchId)) : rows
  const items = scoped
    .map((r) => ({
      id: r.id,
      display_id: r.display_id,
      status: r.status,
      employee: r.employee,
      createdAt: r.createdAt,
      branchName: r.branchName,
      branchLocation: r.branchLocation,
      managerName: r.managerName,
      managerImageUrl: r.managerImageUrl,
      startDate: toDateOnly(r.startDate),
      endDate: toDateOnly(r.endDate),
      dayCount: Number(r.dayCount),
      reason: r.reason,
    }))
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
  return {
    items: items.slice(0, ATTENTION_LIMIT),
    total: items.length,
    companyPendingCount: rows.length,
  }
}

export async function getCompanyDetail(tenantId, { from, to, branchIds = null }) {
  const [daily, products, employees, leaves] = await Promise.all([
    dailyByBranch(tenantId, { from, to, branchIds }),
    productsByBranch(tenantId, { from, to, branchIds }),
    topEmployees(tenantId, { from, to, branchIds }),
    pendingLeaves(tenantId, branchIds),
  ])
  return { range: { from, to }, daily, products, employees, pendingLeaves: leaves }
}
