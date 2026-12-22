import test from 'node:test'
import assert from 'node:assert/strict'
import { after } from 'node:test'
import { pool } from '../src/config/db.js'
import { listStockAlerts, getOverviewKpis } from '../src/modules/inventory-manager/dashboard/dashboard.model.js'
import { getBranchStockHealth, getInventoryStatusChart } from '../src/modules/branch-manager/dashboard/dashboard.model.js'

const TENANT = '33333333-3333-3333-3333-333333333333'
const rnd = () => Math.random().toString(36).slice(2, 8)

async function setup() {
  const { rows: b } = await pool.query(`INSERT INTO branches (tenant_id, name) VALUES ($1, $2) RETURNING id`, [TENANT, `D-${rnd()}`])
  const branchId = b[0].id
  const mk = async (name, qty, reorder) => (await pool.query(
    `INSERT INTO products (tenant_id, type, item_code, name, scale, barcode, branch_id, quantity, reorder_point, purchase_price, selling_price, status)
     VALUES ($1, 'single', $2, $3, 'pcs', $4, $5, $6, $7, 0, 0, 'active') RETURNING id`,
    [TENANT, `D-${rnd()}`, name, `D-${rnd()}`, branchId, qty, reorder])).rows[0].id
  const out = await mk('Out item', 0, 5)
  const low = await mk('Low item', 2, 5)
  const ok = await mk('OK item', 50, 5)
  // Branch request for the OK product: must NOT change its status (it is a request, not stock)
  await pool.query(
    `INSERT INTO stock_requests (tenant_id, product_id, branch_id, kind, status, remaining_quantity)
     VALUES ($1, $2, $3, 'request', 'open', 30)`, [TENANT, ok, branchId])
  return { branchId, out, low, ok, ids: [out, low, ok] }
}

async function cleanup({ branchId, ids }) {
  await pool.query('DELETE FROM stock_requests WHERE product_id = ANY($1)', [ids])
  await pool.query('DELETE FROM products WHERE id = ANY($1)', [ids])
  await pool.query('DELETE FROM branches WHERE id = $1', [branchId])
}

test('alerts: status comes from products stock, not from branch request quantity', async () => {
  const s = await setup()
  try {
    const res = await listStockAlerts(TENANT, { branchId: s.branchId, limit: 50 })
    const byName = Object.fromEntries(res.items.map((i) => [i.name + ':' + i.source, i]))
    assert.equal(byName['Out item:stock'].status, 'out')
    assert.equal(byName['Low item:stock'].status, 'low')
    assert.equal(byName['OK item:stock'], undefined, 'healthy product must not appear as a stock alert')
    const req = byName['OK item:branch_request']
    assert.ok(req, 'open branch request is listed')
    assert.equal(req.status, 'in', 'request of 30 on 50 on hand must not be out or low')
    assert.equal(Number(req.remainingNumber), 30)
  } finally { await cleanup(s) }
})

test('overview: stock-health counts for the branch', async () => {
  const s = await setup()
  try {
    const k = await getOverviewKpis(TENANT, { branchId: s.branchId })
    assert.equal(k.outOfStock, 1)
    assert.equal(k.lowStock, 1)
    assert.equal(k.openBranchRequests, 1)
    assert.equal(k.purchaseOrdersAwaitingApproval, 0)
    assert.equal(k.priceReviewsPending, 0)
  } finally { await cleanup(s) }
})

test('branch stock health: product counts despite missing or stale branch inventory, open requests and oldest age', async () => {
  const s = await setup()
  try {
    await pool.query(
      `INSERT INTO branch_inventory (tenant_id, branch_id, product_id, quantity) VALUES ($1,$2,$3,50),($1,$2,$4,0)`,
      [TENANT, s.branchId, s.low, s.ok],
    )
    const h = await getBranchStockHealth(TENANT, s.branchId)
    assert.equal(h.outOfStock, 1)
    assert.equal(h.lowStock, 1)
    const chart = await getInventoryStatusChart(TENANT, { branchId: s.branchId })
    assert.equal(chart.total, 3)
    assert.deepEqual(chart.items.map(i => i.status), ['red', 'yellow', 'green'])
    assert.equal(h.openStockRequests, 1)
    assert.ok(h.oldestOpenRequestAgeSeconds >= 0)
    assert.equal(h.purchaseOrdersAwaitingApproval, 0)
  } finally {
    await pool.query('DELETE FROM branch_inventory WHERE branch_id = $1', [s.branchId])
    await cleanup(s)
  }
})

after(async () => { await pool.end() })

test('single IM dashboard endpoint returns kpis, alert page and stock graph in one payload', async () => {
  const { dashboard } = await import('../src/modules/inventory-manager/dashboard/dashboard.controller.js')
  const s = await setup()
  try {
    const out = {}
    const res = {
      status() { return this },
      json(body) { out.body = body; return this },
    }
    const req = {
      tenantId: TENANT,
      user: { role: 'b2b_admin', branchId: null },
      query: {},
      validated: { query: { page: 1, limit: 8 } },
    }
    await dashboard(req, res)
    const { kpis, alerts, stockGraph } = out.body.data
    assert.equal(kpis.outOfStock >= 1, true)
    assert.equal(kpis.openBranchRequests >= 1, true)
    assert.ok(Array.isArray(alerts.items) && alerts.pagination)
    assert.ok(Array.isArray(stockGraph))
  } finally { await cleanup(s) }
})

test('variant parent (no own stock) is not counted as out of stock or listed as an alert', async () => {
  const s = await setup()
  const { rows } = await pool.query(
    `INSERT INTO products (tenant_id, type, item_code, name, scale, barcode, branch_id, quantity, reorder_point, purchase_price, selling_price, status)
     VALUES ($1, 'variant', $2, 'Variant parent', 'pcs', $3, $4, 0, 0, 0, 0, 'active') RETURNING id`,
    [TENANT, `D-${rnd()}`, `D-${rnd()}`, s.branchId])
  const parentId = rows[0].id
  try {
    const k = await getOverviewKpis(TENANT, { branchId: s.branchId })
    assert.equal(k.outOfStock, 1, 'only the real out-of-stock item counts')
    const h = await getBranchStockHealth(TENANT, s.branchId)
    assert.equal(h.outOfStock, k.outOfStock)
    const res = await listStockAlerts(TENANT, { branchId: s.branchId, limit: 50 })
    assert.equal(res.items.some((i) => i.name === 'Variant parent'), false)
  } finally {
    await pool.query('DELETE FROM products WHERE id = $1', [parentId])
    await cleanup(s)
  }
})
