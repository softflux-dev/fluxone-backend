import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readdir, readFile } from 'node:fs/promises'
import test from 'node:test'
import express from 'express'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import './single-connection.mjs'
import { hashToken } from '../../../src/utils/sessionToken.util.js'

test('invoice document push, replay, adjustments, history and legacy compatibility', async (t) => {
  const db = await PGlite.create()
  const pg = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0 })
  let server
  let pool
  t.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve))
    await pool?.end()
    await pg.stop()
    await db.close()
  })
  const migrations = new URL('../../../database/migrations/', import.meta.url)
  const apply = async (name) => db.exec((await readFile(new URL(name, migrations), 'utf8')).replace(/CREATE EXTENSION[^;]*;/gi, ''))
  for (const name of (await readdir(migrations)).filter((file) => file.endsWith('.sql') && file < '070').sort()) await apply(name)
  const one = async (sql, params) => (await db.query(sql, params)).rows[0]
  const { id: tenantId } = await one(`INSERT INTO tenants (name, slug, company_prefix, status)
    VALUES ('Flux Shop', 'flux-shop', 'FLX', 'active') RETURNING id`)
  const { id: branchId } = await one(`INSERT INTO branches (tenant_id, name) VALUES ($1, 'Main') RETURNING id`, [tenantId])
  const { id: userId } = await one(`INSERT INTO users (tenant_id, role_id, full_name, email, password_hash, is_active)
    VALUES ($1, 3, 'Owner', 'owner@example.test', 'fixture', true) RETURNING id`, [tenantId])
  const token = 'invoice-contract-test'
  const legacyToken = 'invoice-contract-legacy-test'
  for (const value of [token, legacyToken]) await db.query(`INSERT INTO auth_sessions
    (id, tenant_id, user_id, token_hash, expires_at, absolute_expires_at)
    VALUES ($1, $2, $3, $4, now() + interval '1 day', now() + interval '2 days')`, [randomUUID(), tenantId, userId, hashToken(value)])
  const { id: productId } = await one(`INSERT INTO products
    (tenant_id, branch_id, type, item_code, name, scale, barcode, purchase_price, selling_price, quantity)
    VALUES ($1, $2, 'single', 'SKU-1', 'Fixture', 'each', '1234', 5, 10, 40) RETURNING id`, [tenantId, branchId])
  await db.query('INSERT INTO branch_inventory (tenant_id, branch_id, product_id, quantity) VALUES ($1, $2, $3, 40)', [tenantId, branchId, productId])
  const { id: backfillId } = await one('INSERT INTO sales (tenant_id, branch_id) VALUES ($1, $2) RETURNING id', [tenantId, branchId])
  const { id: uncertainId } = await one("INSERT INTO sales (tenant_id, branch_id, sale_number) VALUES ($1, $2, 'INV-old') RETURNING id", [tenantId, branchId])
  await apply('070_pos_invoice_documents.sql')
  assert.match((await one('SELECT invoice_id FROM sales WHERE id = $1', [backfillId])).invoice_id, /^[A-Z0-9]{8}$/)
  assert.equal((await one('SELECT invoice_id FROM sales WHERE id = $1', [uncertainId])).invoice_id, null)

  await pg.start()
  const previousDatabaseUrl = process.env.DATABASE_URL
  process.env.DATABASE_URL = `postgres://test:test@127.0.0.1:${pg.server.address().port}/test`
  t.after(() => {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = previousDatabaseUrl
  })
  const { default: routes } = await import('../../../src/modules/sync/sync.routes.js')
  const { authMiddleware } = await import('../../../src/middlewares/auth.middleware.js')
  const { errorMiddleware } = await import('../../../src/middlewares/error.middleware.js')
  pool = (await import('../../../src/config/db.js')).pool
  const app = express()
  app.use(express.json())
  app.use('/api/sync', authMiddleware, routes)
  app.use(errorMiddleware)
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const api = `http://127.0.0.1:${server.address().port}/api/sync`
  async function request(path, bearer = token, body) {
    const response = await fetch(`${api}${path}`, {
      headers: { authorization: `Bearer ${bearer}`, ...(body && { 'content-type': 'application/json' }) },
      method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
    })
    const json = await response.json()
    assert.equal(response.status, body ? 202 : 200, JSON.stringify(json))
    return json.data
  }
  const push = (events, bearer = token) => request('/push', bearer, { branchId, deviceId: 'till-a', events })
  const line = (extra) => ({ invoiceItemId: randomUUID(), productId, quantity: 1, unitPrice: 10, lineTotal: 10, ...extra })
  const sale = (invoiceId, lines = [line()]) => ({ clientEventId: randomUUID(), eventType: 'sale',
    payload: { invoiceId, documentKind: 'sale', saleNumber: 'FLX-SAL-00001', originalInvoiceId: null, total: 10, lines } })
  const first = sale('INV00001', [line(), line()])
  const returned = { clientEventId: randomUUID(), eventType: 'refund', payload: {
    invoiceId: 'INV00002', documentKind: 'return', saleNumber: null, originalInvoiceId: first.payload.invoiceId,
    refundAmount: 10, lines: [line({ originalItemId: first.payload.lines[0].invoiceItemId })],
  } }
  const exchange = { clientEventId: randomUUID(), eventType: 'sale', payload: {
    invoiceId: 'INV00003', documentKind: 'exchange', saleNumber: 'FLX-SAL-00001', originalInvoiceId: first.payload.invoiceId,
    lines: [line({ isExchange: true })], returnedLines: [line({ originalItemId: first.payload.lines[1].invoiceItemId })],
  } }
  const early = await push([returned])
  assert.equal(early.rejected[0].code, 'ORIGINAL_INVOICE_PENDING')
  assert.equal(early.rejected[0].retryable, true)
  assert.equal((await push([{ ...returned, payload: { ...returned.payload, refundAmount: 11 } }]))
    .rejected[0].code, 'CLIENT_EVENT_ID_CONFLICT')

  const second = { ...sale('INV00004'), deviceId: 'till-b' }
  const docAck = (event, result) => result.events.find((row) => row.clientEventId === event.clientEventId)
  const batch = await push([first, returned, exchange, second])
  assert.deepEqual(batch.rejected, [])
  const rootAck = docAck(first, batch)
  assert.equal(rootAck.invoiceId, first.payload.invoiceId)
  assert.match(rootAck.saleNumber, /^FLX-SAL-\d{5}$/)
  assert.doesNotMatch(rootAck.saleNumber, /^FLX-SAL-00001$/)
  assert.equal(docAck(returned, batch).saleNumber, rootAck.saleNumber)
  assert.equal(docAck(exchange, batch).saleNumber, rootAck.saleNumber)
  assert.notEqual(docAck(second, batch).saleNumber, rootAck.saleNumber)
  assert.equal(Number(docAck(second, batch).saleNumber.slice(-5)), Number(rootAck.saleNumber.slice(-5)) + 1)
  assert.notEqual(docAck(returned, batch).saleId, rootAck.saleId)
  assert.deepEqual((await push([first, returned, exchange])).events, batch.events.slice(0, 3))
  assert.equal((await push([{ ...first, payload: { ...first.payload, total: 99 } }])).rejected[0].code, 'CLIENT_EVENT_ID_CONFLICT')
  assert.equal((await push([sale(first.payload.invoiceId)])).rejected[0].code, 'INVOICE_ID_CONFLICT')
  assert.equal((await push([sale('invalid1')])).rejected[0].code, 'SALE_VALIDATION_FAILED')
  const repeat = { ...returned, clientEventId: randomUUID(), payload: { ...returned.payload, invoiceId: 'INV00005' } }
  assert.equal((await push([repeat])).rejected[0].code, 'INVOICE_LINE_CONFLICT')
  const wrongParent = { ...repeat, clientEventId: randomUUID(), payload: {
    ...repeat.payload, originalInvoiceId: exchange.payload.invoiceId,
  } }
  assert.equal((await push([wrongParent])).rejected[0].code, 'ORIGINAL_INVOICE_INVALID')
  const parent = await one('SELECT invoice_type, status FROM sales WHERE id = $1', [rootAck.saleId])
  assert.deepEqual(parent, { invoice_type: 'sale', status: 'completed' })
  assert.equal((await one('SELECT count(*)::int AS n FROM inventory_ledger')).n, 6)
  const failedExchange = { ...exchange, clientEventId: randomUUID(), payload: {
    ...exchange.payload, invoiceId: 'INV00006', originalInvoiceId: second.payload.invoiceId,
    returnedLines: [line({ originalItemId: second.payload.lines[0].invoiceItemId })],
    lines: [line({ quantity: 1000 })],
  } }
  assert.equal((await push([failedExchange])).rejected[0].code, 'INSUFFICIENT_STOCK')
  assert.equal((await one('SELECT count(*)::int AS n FROM inventory_ledger')).n, 6)
  assert.equal(await one("SELECT 1 FROM sales WHERE invoice_id = 'INV00006'"), undefined)

  const history = `/sales?branchId=${branchId}`
  const firstPage = await request(`${history}&limit=1`)
  assert.equal(firstPage.invoiceContractVersion, 2)
  const ordered = [...firstPage.items]
  for (let page = 2; page <= firstPage.pagination.pageCount; page += 1) {
    ordered.push(...(await request(`${history}&limit=1&page=${page}`)).items)
  }
  assert.deepEqual(ordered.slice(1).map((doc) => doc.invoiceId), ['INV00001', 'INV00002', 'INV00003', 'INV00004'])
  assert.deepEqual(ordered.slice(1, 4).map((doc) => doc.saleNumber), Array(3).fill(rootAck.saleNumber))
  assert.deepEqual(ordered.slice(2, 4).map((doc) => doc.originalInvoiceId), Array(2).fill(first.payload.invoiceId))
  assert.equal(ordered[2].items[0].originalItemId, first.payload.lines[0].invoiceItemId)
  assert.equal(ordered[2].items[0].invoiceItemId, returned.payload.lines[0].invoiceItemId)
  assert.equal(ordered[3].items.filter((item) => item.isReturned).length, 1)
  assert.equal((await request(`${history}&invoiceContractVersion=2`, legacyToken)).invoiceContractVersion, 2)
  assert.equal((await request(`/bootstrap?branchId=${branchId}`)).capabilities.invoiceDocumentVersion, 2)
  assert.equal((await request(`/delta?branchId=${branchId}&since=2026-01-01T00%3A00%3A00Z`)).capabilities.invoiceDocumentVersion, 2)

  const legacySale = { clientEventId: randomUUID(), eventType: 'sale', payload: {
    saleNumber: 'LEGACY-123', total: 10, lines: [line()],
  } }
  const attendance = { clientEventId: randomUUID(), eventType: 'attendance', payload: {} }
  const legacyAck = await push([legacySale, attendance], legacyToken)
  assert.deepEqual(legacyAck.accepted, [legacySale.clientEventId, attendance.clientEventId])
  const { display_id: legacyDisplay } = await one('SELECT display_id FROM sales WHERE id = $1', [legacyAck.events[0].saleId])
  assert.equal(Number(legacyDisplay.slice(-5)), Number(docAck(second, batch).saleNumber.slice(-5)) + 1)
  assert.equal((await push([{ ...legacySale, clientEventId: randomUUID() }], legacyToken)).skipped[0].code, 'sale_number_exists')
  const legacyRefund = { clientEventId: randomUUID(), eventType: 'refund', payload: {
    saleNumber: 'LEGACY-123', status: 'refunded', lines: [line()],
  } }
  assert.equal((await push([legacyRefund], legacyToken)).events[0].saleId, legacyAck.events[0].saleId)
  const legacy = await request(history, legacyToken)
  assert.equal(legacy.invoiceContractVersion, undefined)
  assert.equal(legacy.items.find((doc) => doc.saleNumber === 'LEGACY-123').status, 'refunded')
  assert.ok(legacy.items.every((doc) => doc.invoiceId === undefined))
})
