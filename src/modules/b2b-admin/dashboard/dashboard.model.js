import { tenantQuery } from '../../../config/db.js'
import { DEFAULT_CURRENCY, formatMoney, normalizeCurrency } from '../../../utils/currency.util.js'
import { convertAmount } from '../../../utils/fx.util.js'
import { getRatesToPkr } from '../settings/settings.model.js'

const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function toDateParam(value) {
  if (!value) return null
  if (value instanceof Date) return value.toISOString().slice(0, 10)
  return String(value).slice(0, 10)
}

function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

function round1(value) {
  return Math.round(num(value) * 10) / 10
}

function formatRs(value, currency = DEFAULT_CURRENCY) {
  return formatMoney(value, currency)
}

function shiftDays(isoDate, days) {
  const d = new Date(`${isoDate}T12:00:00.000Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

function monthStart(isoDate) {
  return `${isoDate.slice(0, 7)}-01`
}

function addMonths(isoDate, delta) {
  const d = new Date(`${isoDate}T12:00:00.000Z`)
  d.setUTCMonth(d.getUTCMonth() + delta)
  return d.toISOString().slice(0, 10)
}

function yearStart(year) {
  return `${year}-01-01`
}

function buildKpiBlock({ value, previous, comparisonText, sublabel, target, currency }) {
  const current = num(value)
  const prev = num(previous)
  let changePct = 0
  if (prev > 0) changePct = round1(((current - prev) / prev) * 100)
  else if (current > 0) changePct = 100

  const targetProgressPct =
    target && target > 0 ? round1(Math.min(200, (current / target) * 100)) : null
  const code = normalizeCurrency(currency || DEFAULT_CURRENCY)

  return {
    value: current,
    formatted: formatRs(current, code),
    changePct,
    isPositive: changePct >= 0,
    comparisonText,
    sublabel: sublabel || null,
    targetProgressPct,
  }
}

async function listTenantBranches(tenantId, branchIds = null) {
  const { rows } = await tenantQuery(
    tenantId,
    `
      SELECT id, name
      FROM branches
      WHERE tenant_id = $1
        AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[]))
      ORDER BY name ASC
    `,
    [branchIds],
  )
  return rows
}

async function salesNet(tenantId, { from, to, branchIds, ratesToPkr, targetCurrency }) {
  const target = normalizeCurrency(targetCurrency || DEFAULT_CURRENCY)
  const rates = ratesToPkr || { [DEFAULT_CURRENCY]: 1 }

  const { rows } = await tenantQuery(
    tenantId,
    `
      SELECT
        COALESCE(currency, 'PKR') AS currency,
        count(*)::int AS "saleCount",
        COALESCE(sum(final_amount), 0)::float8 AS revenue,
        COALESCE(sum(final_amount - CASE WHEN status = 'partial_refund' THEN return_amount ELSE 0 END), 0)::float8 AS earning,
        COALESCE(sum(CASE WHEN status = 'partial_refund' THEN return_amount ELSE 0 END), 0)::float8 AS "returnAmount"
      FROM sales
      WHERE tenant_id = $1
        AND status IN ('completed', 'partial_refund')
        AND ($2::date IS NULL OR sold_at::date >= $2::date)
        AND ($3::date IS NULL OR sold_at::date <= $3::date)
        AND ($4::uuid[] IS NULL OR branch_id = ANY($4::uuid[]))
      GROUP BY COALESCE(currency, 'PKR')
    `,
    [from, to, branchIds],
  )

  let saleCount = 0
  let revenue = 0
  let earning = 0
  let returnAmount = 0
  for (const row of rows) {
    saleCount += num(row.saleCount)
    revenue += convertAmount(row.revenue, row.currency, target, rates)
    earning += convertAmount(row.earning, row.currency, target, rates)
    returnAmount += convertAmount(row.returnAmount, row.currency, target, rates)
  }
  return { saleCount, revenue, earning, returnAmount }
}

export async function salesProfit(tenantId, { from, to, branchIds }) {
  const { rows } = await tenantQuery(
    tenantId,
    `
      SELECT
        COALESCE(sum(si.line_total), 0)::float8 AS revenue,
        COALESCE(
          sum(
            si.line_total - (si.quantity * COALESCE(si.unit_cost, p.purchase_price, 0))
          ),
          0
        )::float8 AS profit
      FROM sale_items si
      JOIN sales s ON s.id = si.sale_id AND s.tenant_id = si.tenant_id
      JOIN products p ON p.id = si.product_id AND p.tenant_id = si.tenant_id
      WHERE si.tenant_id = $1
        AND s.status IN ('completed', 'partial_refund')
        AND si.is_exchange = false
        AND ($2::date IS NULL OR s.sold_at::date >= $2::date)
        AND ($3::date IS NULL OR s.sold_at::date <= $3::date)
        AND ($4::uuid[] IS NULL OR s.branch_id = ANY($4::uuid[]))
    `,
    [from, to, branchIds],
  )
  return {
    revenue: num(rows[0]?.revenue),
    profit: num(rows[0]?.profit),
  }
}

function daySpanInclusive(from, to) {
  const a = new Date(`${from}T12:00:00.000Z`)
  const b = new Date(`${to}T12:00:00.000Z`)
  return Math.max(1, Math.round((b - a) / 86400000) + 1)
}

async function buildKpis(tenantId, { from, to, branchIds }) {
  const asOf = to
  const spanDays = daySpanInclusive(from, to)
  const prevTo = shiftDays(from, -1)
  const prevFrom = shiftDays(prevTo, -(spanDays - 1))
  const thisMonthFrom = monthStart(asOf)
  const prevMonthAnchor = addMonths(thisMonthFrom, -1)
  const prevMonthFrom = monthStart(prevMonthAnchor)
  // Last closed calendar month relative to range end
  const lastMonthTo = shiftDays(thisMonthFrom, -1)
  const year = Number(asOf.slice(0, 4))
  const ytdFrom = yearStart(year)
  const prevYtdFrom = yearStart(year - 1)
  const prevYtdTo = `${year - 1}-${asOf.slice(5)}`

  const [{ rows: curRows }, ratesToPkr] = await Promise.all([
    tenantQuery(
      tenantId,
      `SELECT COALESCE(default_currency, $2) AS c FROM tenants WHERE id = $1 LIMIT 1`,
      [DEFAULT_CURRENCY],
    ),
    getRatesToPkr(tenantId),
  ])
  const currency = normalizeCurrency(curRows[0]?.c || DEFAULT_CURRENCY)
  const netOpts = { branchIds, ratesToPkr, targetCurrency: currency }

  const todayIso = new Date().toISOString().slice(0, 10)
  const yesterdayIso = shiftDays(todayIso, -1)

  const [
    period,
    previousPeriod,
    todaySales,
    yesterdaySales,
    lastMonth,
    priorMonth,
    thisYear,
    prevYearYtd,
  ] = await Promise.all([
    salesNet(tenantId, { from, to, ...netOpts }),
    salesNet(tenantId, { from: prevFrom, to: prevTo, ...netOpts }),
    salesNet(tenantId, { from: todayIso, to: todayIso, ...netOpts }),
    salesNet(tenantId, { from: yesterdayIso, to: yesterdayIso, ...netOpts }),
    salesNet(tenantId, { from: prevMonthFrom, to: lastMonthTo, ...netOpts }),
    salesNet(tenantId, {
      from: monthStart(addMonths(prevMonthFrom, -1)),
      to: shiftDays(prevMonthFrom, -1),
      ...netOpts,
    }),
    salesNet(tenantId, { from: ytdFrom, to: asOf, ...netOpts }),
    salesNet(tenantId, { from: prevYtdFrom, to: prevYtdTo, ...netOpts }),
  ])

  const periodAvgTicket =
    period.saleCount > 0 ? Math.round(period.earning / period.saleCount) : 0
  const periodLabel = from === to ? from : `${from} → ${to}`

  return {
    // Today card: today only, compared with yesterday (dev notes, Main artboard).
    todayEarning: buildKpiBlock({
      value: todaySales.earning,
      previous: yesterdaySales.earning,
      comparisonText: `vs yesterday (${formatRs(yesterdaySales.earning, currency)})`,
      sublabel: todayIso,
      target: null,
      currency,
    }),
    lastMonthEarning: buildKpiBlock({
      value: lastMonth.earning,
      previous: priorMonth.earning,
      comparisonText: `vs. prior month (${formatRs(priorMonth.earning, currency)})`,
      sublabel: `${prevMonthFrom} → ${lastMonthTo}`,
      target: null,
      currency,
    }),
    thisYearEarning: buildKpiBlock({
      value: thisYear.earning,
      previous: prevYearYtd.earning,
      comparisonText: `YTD vs ${year - 1} same period`,
      sublabel: `${ytdFrom} → ${asOf}`,
      target: null,
      currency,
    }),
    // Total Sale: completed transactions in the selected range (count shown on the card).
    totalSale: {
      ...buildKpiBlock({
        value: period.earning,
        previous: previousPeriod.earning,
        comparisonText: branchIds ? 'Selected branch · selected range' : 'All branches · selected range',
        sublabel: `Avg ticket: ${formatRs(periodAvgTicket, currency)}`,
        target: null,
        currency,
      }),
      transactions: period.saleCount,
      formattedTransactions: `${period.saleCount.toLocaleString('en-PK')} orders`,
    },
  }
}

async function monthlyBranchSeries(tenantId, { from, to, branchIds }) {

  const { rows } = await tenantQuery(
    tenantId,
    `
      SELECT
        extract(month FROM s.sold_at)::int AS "monthIndex",
        s.branch_id AS "branchId",
        b.name AS "branchName",
        COALESCE(sum(s.final_amount), 0)::float8 AS revenue,
        COALESCE(sum(s.final_amount - CASE WHEN s.status = 'partial_refund' THEN s.return_amount ELSE 0 END), 0)::float8 AS earning
      FROM sales s
      JOIN branches b ON b.id = s.branch_id AND b.tenant_id = s.tenant_id
      WHERE s.tenant_id = $1
        AND s.status IN ('completed', 'partial_refund')
        AND s.sold_at::date >= $2::date
        AND s.sold_at::date <= $3::date
        AND ($4::uuid[] IS NULL OR s.branch_id = ANY($4::uuid[]))
      GROUP BY 1, 2, 3
      ORDER BY 1, 3
    `,
    [from, to, branchIds],
  )

  // Prefer COGS-based profit per month/branch when line items exist
  const { rows: profitRows } = await tenantQuery(
    tenantId,
    `
      SELECT
        extract(month FROM s.sold_at)::int AS "monthIndex",
        s.branch_id AS "branchId",
        COALESCE(
          sum(si.line_total - (si.quantity * COALESCE(si.unit_cost, p.purchase_price, 0))),
          0
        )::float8 AS profit
      FROM sale_items si
      JOIN sales s ON s.id = si.sale_id AND s.tenant_id = si.tenant_id
      JOIN products p ON p.id = si.product_id AND p.tenant_id = si.tenant_id
      WHERE si.tenant_id = $1
        AND s.status IN ('completed', 'partial_refund')
        AND si.is_exchange = false
        AND s.sold_at::date >= $2::date
        AND s.sold_at::date <= $3::date
        AND ($4::uuid[] IS NULL OR s.branch_id = ANY($4::uuid[]))
      GROUP BY 1, 2
    `,
    [from, to, branchIds],
  )

  const profitMap = new Map(
    profitRows.map((r) => [`${r.monthIndex}:${r.branchId}`, num(r.profit)]),
  )

  return rows.map((r) => ({
    monthIndex: r.monthIndex,
    branchId: r.branchId,
    branchName: r.branchName,
    revenue: num(r.revenue),
    earning: num(r.earning),
    profit: profitMap.has(`${r.monthIndex}:${r.branchId}`)
      ? profitMap.get(`${r.monthIndex}:${r.branchId}`)
      : num(r.earning),
  }))
}

async function buildBranchProfitOverview(tenantId, { from, to, branches, currency, branchIds }) {
  const code = normalizeCurrency(currency || DEFAULT_CURRENCY)
  const series = await monthlyBranchSeries(tenantId, { from, to, branchIds })
  const branchList = branches.length
    ? branches
    : [...new Map(series.map((s) => [s.branchId, { id: s.branchId, name: s.branchName }])).values()]

  const year = Number(to.slice(0, 4))
  const sameYear = from.slice(0, 4) === to.slice(0, 4)
  const monthStartIdx = sameYear ? Number(from.slice(5, 7)) : 1
  const monthEndIdx = sameYear ? Number(to.slice(5, 7)) : 12

  const monthlyData = []
  let totalRevenue = 0
  let totalProfit = 0
  const branchProfitTotals = new Map()

  for (let m = monthStartIdx; m <= monthEndIdx; m += 1) {
    const monthRows = series.filter((s) => s.monthIndex === m)
    const revenue = monthRows.reduce((sum, r) => sum + r.revenue, 0)
    const profit = monthRows.reduce((sum, r) => sum + r.profit, 0)
    totalRevenue += revenue
    totalProfit += profit

    const byBranch = monthRows.map((r) => {
      branchProfitTotals.set(
        r.branchId,
        (branchProfitTotals.get(r.branchId) || 0) + r.profit,
      )
      return {
        branchId: r.branchId,
        branchName: r.branchName,
        revenue: r.revenue,
        profit: r.profit,
      }
    })

    // Ensure every known branch appears (zeros) for stable charts
    for (const b of branchList) {
      if (!byBranch.some((x) => x.branchId === b.id)) {
        byBranch.push({
          branchId: b.id,
          branchName: b.name,
          revenue: 0,
          profit: 0,
        })
      }
    }

    monthlyData.push({
      month: MONTH_LABELS[m - 1],
      monthIndex: m,
      revenue,
      profit,
      marginPct: revenue > 0 ? round1((profit / revenue) * 100) : 0,
      branches: byBranch.sort((a, b) => a.branchName.localeCompare(b.branchName)),
    })
  }

  let topBranch = null
  for (const b of branchList) {
    const profit = branchProfitTotals.get(b.id) || 0
    if (!topBranch || profit > topBranch.profit) {
      topBranch = { id: b.id, name: b.name, profit }
    }
  }

  const filterBranches = [
    { id: 'all', name: 'All Branches (Consolidated)' },
    ...branchList.map((b) => ({ id: b.id, name: b.name })),
  ]

  return {
    year,
    from,
    to,
    branches: filterBranches,
    summary: {
      totalRevenue,
      totalRevenueFormatted: formatRs(totalRevenue, code),
      totalProfit,
      totalProfitFormatted: formatRs(totalProfit, code),
      avgMarginPct: totalRevenue > 0 ? round1((totalProfit / totalRevenue) * 100) : 0,
      topBranch: topBranch
        ? {
            id: topBranch.id,
            name: topBranch.name,
            profit: topBranch.profit,
            profitFormatted: formatRs(topBranch.profit, code),
          }
        : null,
    },
    monthlyData,
  }
}

async function buildInventoryStatus(tenantId, { branchIds, asOfDate, currency }) {
  const code = normalizeCurrency(currency || DEFAULT_CURRENCY)
  const { rows } = await tenantQuery(
    tenantId,
    `
      SELECT
        b.id AS "branchId",
        b.name AS "branchName",
        count(p.id)::int AS "totalSkus",
        count(p.id) FILTER (
          WHERE COALESCE(bi.quantity, 0) > p.reorder_point
        )::int AS "healthyStock",
        count(p.id) FILTER (
          WHERE COALESCE(bi.quantity, 0) > 0
            AND COALESCE(bi.quantity, 0) <= p.reorder_point
        )::int AS "lowStock",
        count(p.id) FILTER (
          WHERE COALESCE(bi.quantity, 0) > 0
            AND COALESCE(bi.quantity, 0) <= GREATEST(p.reorder_point * 0.25, 1)
            AND COALESCE(bi.quantity, 0) <= p.reorder_point
        )::int AS "criticalStock",
        count(p.id) FILTER (
          WHERE COALESCE(bi.quantity, 0) <= 0
        )::int AS "outOfStock",
        COALESCE(sum(COALESCE(bi.quantity, 0)), 0)::float8 AS "totalUnits",
        COALESCE(
          sum(COALESCE(bi.quantity, 0) * COALESCE(p.purchase_price, 0)),
          0
        )::float8 AS valuation
      FROM branches b
      LEFT JOIN products p
        ON p.tenant_id = b.tenant_id
       AND p.status = 'active'
       AND (p.branch_id IS NULL OR p.branch_id = b.id)
      LEFT JOIN branch_inventory bi
        ON bi.tenant_id = b.tenant_id
       AND bi.branch_id = b.id
       AND bi.product_id = p.id
      WHERE b.tenant_id = $1
        AND ($2::uuid[] IS NULL OR b.id = ANY($2::uuid[]))
      GROUP BY b.id, b.name
      ORDER BY b.name ASC
    `,
    [branchIds],
  )

  const branchBreakdown = rows.map((r) => {
    const totalSkus = r.totalSkus || 0
    const healthy = r.healthyStock || 0
    const low = r.lowStock || 0
    // Avoid double-counting: critical is subset of low; chart uses critical+out as red stack
    const critical = Math.min(r.criticalStock || 0, low)
    const out = r.outOfStock || 0
    const healthScore =
      totalSkus > 0 ? round1((healthy / totalSkus) * 100) : null

    return {
      branchId: r.branchId,
      branchName: r.branchName,
      healthyStock: healthy,
      lowStock: Math.max(low - critical, 0),
      criticalStock: critical,
      outOfStock: out,
      totalSkus,
      totalUnits: num(r.totalUnits),
      valuation: num(r.valuation),
      valuationFormatted: formatRs(r.valuation, code),
      healthScore,
    }
  })

  const totalSkus = branchBreakdown.reduce((s, b) => s + b.totalSkus, 0)
  const healthy = branchBreakdown.reduce((s, b) => s + b.healthyStock, 0)
  const criticalAlerts = branchBreakdown.reduce(
    (s, b) => s + b.criticalStock + b.outOfStock,
    0,
  )
  const totalUnits = branchBreakdown.reduce((s, b) => s + b.totalUnits, 0)
  const valuation = branchBreakdown.reduce((s, b) => s + b.valuation, 0)

  return {
    asOfDate,
    timestamp: `As of ${asOfDate} · live stock`,
    summary: {
      totalStockUnits: totalUnits,
      totalValuation: valuation,
      totalValuationFormatted: formatRs(valuation, code),
      optimalRate: totalSkus > 0 ? round1((healthy / totalSkus) * 100) : null,
      criticalAlerts,
    },
    branchBreakdown,
  }
}

// Normalize From/To (legacy `date` = single day). Ensures from <= to.
function resolveDashboardRange(filters = {}) {
  const today = new Date().toISOString().slice(0, 10)
  let from =
    toDateParam(filters.from) || toDateParam(filters.date) || today
  let to = toDateParam(filters.to) || toDateParam(filters.date) || today
  if (from > to) {
    const swap = from
    from = to
    to = swap
  }
  return { from, to, date: to }
}

// Full B2B Admin dashboard payload.
// Query: from/to (YYYY-MM-DD), branchId (one uuid) or branch_ids (comma list); omit = all branches.
export async function getAdminDashboard(tenantId, filters = {}) {
  const { from, to, date } = resolveDashboardRange(filters)
  const year = Number(filters.year) || Number(to.slice(0, 4))
  const branchIds = parseBranchIds(filters)

  const [{ rows: curRows }] = await Promise.all([
    tenantQuery(
      tenantId,
      `SELECT COALESCE(default_currency, $2) AS c FROM tenants WHERE id = $1 LIMIT 1`,
      [DEFAULT_CURRENCY],
    ),
  ])
  const currency = normalizeCurrency(curRows[0]?.c || DEFAULT_CURRENCY)

  const branches = await listTenantBranches(tenantId, null)
  const scopedBranches = branchIds
    ? branches.filter((b) => branchIds.includes(b.id))
    : branches

  if (branchIds && scopedBranches.length !== branchIds.length) {
    const err = new Error('Branch not found in this company')
    err.status = 404
    throw err
  }

  const [kpis, branchProfitOverview, branchInventoryStatus] = await Promise.all([
    buildKpis(tenantId, { from, to, branchIds }),
    buildBranchProfitOverview(tenantId, { from, to, branches: scopedBranches, currency, branchIds }),
    buildInventoryStatus(tenantId, { branchIds, asOfDate: to, currency }),
  ])

  return {
    filters: {
      from,
      to,
      date,
      branchId: branchIds?.length === 1 ? branchIds[0] : 'all',
      branchIds: branchIds ?? [],
      year,
      currency,
    },
    branches: [
      { id: 'all', name: 'All Branches (Consolidated)' },
      ...branches.map((b) => ({ id: b.id, name: b.name })),
    ],
    kpis,
    branchProfitOverview,
    branchInventoryStatus,
    aiBusinessInsights: {
      phase: 2,
      available: false,
      message:
        'AI Business Insights Engine is planned for Phase 2 (tomorrow forecast, 7-day product velocity, causality).',
    },
  }
}

// null = every branch. One id (legacy branchId) or several (branch_ids) → array.
function parseBranchIds(filters) {
  const list = filters.branch_ids ?? (filters.branchId ? [filters.branchId] : null)
  return list && list.length ? list : null
}
