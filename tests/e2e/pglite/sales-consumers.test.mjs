import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readdir, readFile } from 'node:fs/promises'
import test from 'node:test'
import express from 'express'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import './single-connection.mjs'

test('Web sales families and reports reconcile legacy and v2 documents by posting date', async (t) => {
  const db = await PGlite.create()
  const pg = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0 })
  let pool
  let server
  t.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve))
    await pool?.end()
    await pg.stop()
    await db.close()
  })
  const migrations = new URL('../../../database/migrations/', import.meta.url)
  for (const file of (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort()) {
    await db.exec((await readFile(new URL(file, migrations), 'utf8')).replace(/CREATE EXTENSION[^;]*;/gi, ''))
  }
  const one = async (sql, params) => (await db.query(sql, params)).rows[0]
  const { id: tenantId } = await one(`INSERT INTO tenants (name, slug, company_prefix, status)
    VALUES ('Pilot Shop', 'pilot-shop', 'PLT', 'active') RETURNING id`)
  const { id: branchId } = await one(`INSERT INTO branches (tenant_id, name) VALUES ($1, 'Main') RETURNING id`, [tenantId])
  const { id: otherBranchId } = await one(`INSERT INTO branches (tenant_id, name) VALUES ($1, 'Other') RETURNING id`, [tenantId])
  const { id: productId } = await one(`INSERT INTO products
    (tenant_id, branch_id, type, item_code, name, scale, barcode, purchase_price, selling_price, quantity)
    VALUES ($1, $2, 'single', 'SKU-1', 'Fixture', 'each', '1234', 4, 10, 40) RETURNING id`, [tenantId, branchId])
  const sale = (...values) => one(`INSERT INTO sales
    (tenant_id, branch_id, invoice_id, original_invoice_id, invoice_type, status, sale_number,
     sold_at, final_amount, paid_amount, return_amount, tax_amount, invoice_details)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id, display_id`,
  [tenantId, branchId, ...values])
  const day1 = '2026-02-12'
  const day2 = '2026-02-13'
  const root = await sale('ROOT0001', null, 'sale', 'completed', null, day1, 100, 120, 20, 10, { changeDue: 20 })
  const returned = await sale('RET00001', 'ROOT0001', 'return', 'refunded', null, day2, 30, 0, 30, 3, {})
  const exchange = await sale('EXC00001', 'ROOT0001', 'exchange', 'completed', null, day2, 25, 10, 5, 2.5,
    { exchangedCredit: 20, replacementTotal: 25, changeDue: 5, netDue: 5 })
  const legacy = await sale(null, null, 'sale', 'partial_refund', 'OLD-456', day2, 50, 50, 10, 4, {})
  const line = (saleId, quantity, total, tax, returned = false, replacement = false, source = null) => one(`INSERT INTO sale_items
    (tenant_id, sale_id, product_id, quantity, line_total, tax_amount, is_returned, is_exchange, original_item_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
  [tenantId, saleId, productId, quantity, total, tax, returned, replacement, source])
  const source = await line(root.id, 10, 100, 10)
  await line(returned.id, 3, 30, 3, true, false, source.id)
  await line(exchange.id, 2, 20, 2, true, false, source.id)
  await line(exchange.id, 2, 25, 2.5, false, true)
  await line(legacy.id, 4, 40, 4)
  await line(legacy.id, 1, 10, 1, true)

  await pg.start()
  process.env.DATABASE_URL = `postgres://test:test@127.0.0.1:${pg.server.address().port}/test`
  pool = (await import('../../../src/config/db.js')).pool
  const { default: routes } = await import('../../../src/modules/branch-manager/branch.routes.js')
  const { errorMiddleware } = await import('../../../src/middlewares/error.middleware.js')
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    req.user = { role: 'branch_manager', branchId: req.header('x-test-branch') || branchId }
    req.tenantId = tenantId
    next()
  })
  app.use(routes)
  app.use(errorMiddleware)
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  async function request(path, status = 200, options) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, options)
    const json = await res.json()
    assert.equal(res.status, status, JSON.stringify(json))
    return json.data ?? json
  }

  const grouped = await request('/sales')
  assert.equal(grouped.items.length, 2)
  const family = grouped.items.find((row) => row.invoiceId)
  assert.equal(family.invoiceId, 'EXC00001')
  assert.equal(family.saleNumber, root.display_id)
  assert.deepEqual(family.documentRefs.map((doc) => doc.invoiceId), ['EXC00001', 'RET00001', 'ROOT0001'])
  assert.deepEqual(grouped.kpis, {
    totalSales: 115, grossSales: 175, totalRefunds: 1, refundAmount: 40, exchangeCredit: 20,
    totalTax: 11.5, netTender: 115, transactionCount: 2,
  })
  const found = await request('/sales?q=ret00001')
  assert.equal(found.items[0].matchedInvoiceId, 'RET00001')
  assert.equal(found.items[0].invoiceId, 'EXC00001')
  assert.equal(found.kpis.totalSales, -30)
  assert.equal((await request('/sales?q=RET000')).items.length, 1)
  assert.equal((await request(`/sales?q=${root.display_id}`)).items.length, 1)
  assert.equal((await request('/sales?q=SAL-OLD-456')).items[0].id, legacy.id)
  const exact = await request('/sales/ret00001')
  assert.equal(exact.document.id, returned.id)
  assert.deepEqual(exact.history.map((doc) => doc.invoiceId), ['EXC00001', 'RET00001', 'ROOT0001'])
  assert.equal((await request(`/sales/${legacy.id}`)).document.legacySaleNumber, 'OLD-456')
  await request('/sales/ROOT0001', 404, { headers: { 'x-test-branch': otherBranchId } })
  const exported = await request('/sales/EXC00001/export')
  assert.equal(exported.documentKind, 'exchange')
  assert.equal(exported.originalInvoiceId, 'ROOT0001')
  assert.equal(exported.saleNumber, root.display_id)
  assert.equal(Number(exported.netTender), 5)
  const refused = await request('/sales/ROOT0001/refund', 409, { method: 'POST' })
  assert.match(refused.error, /use the POS/i)

  const adjustmentDay = { branchId, from: day2, to: day2 }
  const adjustmentQuery = `from=${day2}&to=${day2}`
  const overview = await request(`/dashboard/overview?${adjustmentQuery}`)
  assert.deepEqual(overview.dailySalesSummary, {
    saleCount: 1, totalSales: 75, netSales: 15, totalReturns: 40, exchangeCredit: 20,
    totalDiscount: 0, totalTax: 1.5, totalPaid: 15, itemsSold: 1,
  })
  const branchDashboard = await request(`/dashboard?${adjustmentQuery}`)
  assert.equal(branchDashboard.kpis.totalSales, 15)
  assert.equal(branchDashboard.kpis.netTender, 15)
  const report = await fetch(`http://127.0.0.1:${server.address().port}/dashboard/report?${adjustmentQuery}`)
  assert.equal(report.status, 200)
  assert.match(await report.text(), /Net Sales<strong>15<\/strong>/)

  const { getAdminDashboard } = await import('../../../src/modules/b2b-admin/dashboard/dashboard.model.js')
  const { getBranchDetail } = await import('../../../src/modules/b2b-admin/dashboard/branch-detail.model.js')
  const { getCompanyDetail } = await import('../../../src/modules/b2b-admin/dashboard/company-detail.model.js')
  const { listTaxProfitProducts } = await import('../../../src/modules/b2b-admin/tax-profit/tax-profit.model.js')
  assert.equal((await getAdminDashboard(tenantId, adjustmentDay)).kpis.totalSale.value, 15)
  assert.equal((await getBranchDetail(tenantId, adjustmentDay)).daily[0].revenue, 15)
  assert.equal((await getCompanyDetail(tenantId, adjustmentDay)).daily.days[0].total, 15)
  const taxProfit = await listTaxProfitProducts(tenantId, adjustmentDay)
  assert.equal(taxProfit.items[0].unitsSold, 1)
  assert.equal(taxProfit.items[0].totalRevenue, 15)
  assert.equal(taxProfit.items[0].totalTax, 1.5)
  assert.equal(taxProfit.items[0].totalProfit, 11)

  const day3 = '2026-02-14'
  const paidBack = await sale('EXC00002', 'ROOT0001', 'exchange', 'completed', null, day3, 5, 0, 5, 0.5,
    { exchangedCredit: 10, replacementTotal: 5, changeDue: 5, netDue: -5 })
  await line(paidBack.id, 1, 10, 1, true, false, source.id)
  await line(paidBack.id, 1, 5, 0.5, false, true)
  const paidBackDay = await request(`/dashboard/overview?from=${day3}&to=${day3}`)
  assert.deepEqual(paidBackDay.dailySalesSummary, {
    saleCount: 0, totalSales: 5, netSales: -5, totalReturns: 0, exchangeCredit: 10,
    totalDiscount: 0, totalTax: -0.5, totalPaid: -5, itemsSold: 0,
  })
  assert.equal((await request(`/dashboard/overview?from=${day1}&to=${day1}`)).dailySalesSummary.netSales, 100)
  await request(`/sales/${legacy.id}/refund`, 200, { method: 'POST' })
  assert.equal((await request(`/sales/${legacy.id}`)).document.status, 'refunded')
  assert.equal((await request('/sales/ROOT0001')).document.status, 'completed')
})
