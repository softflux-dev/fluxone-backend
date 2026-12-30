// Enterprise White-Label License, milestone payments (Flow 8.1, 8.3, 8.4). Run alone:
//   node --test --test-concurrency=1 src/modules/super-admin/billing/billing.license.test.js
// Creates test companies named "TEST Licence ..." and removes them at the end.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { query, pool } from '../../../config/db.js'
import * as s from './billing.service.js'

const stamp = Date.now().toString(36)
const ACTOR = 'Automated test'
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10)
const createdTenants = []

async function newCompany(label) {
  const slug = `test-licence-${stamp}-${createdTenants.length}`
  const { rows } = await query(`INSERT INTO tenants (name, slug) VALUES ($1, $2) RETURNING id`, [`TEST Licence ${label}`, slug])
  createdTenants.push(rows[0].id)
  return rows[0].id
}

const PDF = { name: 'contract.pdf', data: Buffer.from('%PDF-1.4\n% test contract\n').toString('base64') }

const MILESTONES = [
  { name: 'Advance', amount: 300, note: 'On signing' },
  { name: 'Delivery', amount: 400 },
  { name: 'Final handover', amount: 300 },
]

async function licence(tenantId, overrides = {}) {
  await s.createEnterpriseLicense(tenantId, {
    fee: 1000, licenseName: 'TEST Licence', productName: 'White Label', licenseIssueDate: day(90),
    milestones: MILESTONES, contractPdf: PDF, ...overrides,
  }, ACTOR)
  const { rows } = await query(`SELECT id FROM billing_tiers WHERE tenant_id = $1 AND kind = 'enterprise'`, [tenantId])
  return rows[0].id
}

const summary = (tierId) => s.licenseSummary({ query }, tierId)
const invoicesOf = async (tenantId) => (await query(
  `SELECT id, status, price::float8 AS amount, invoice_type AS type FROM billing_invoices WHERE tenant_id = $1 AND invoice_type = 'enterprise' ORDER BY created_at`,
  [tenantId])).rows

test('8.3: the first milestone cannot be marked paid without the signed copy; a non-PDF is refused', async () => {
  const t = await newCompany('signed')
  await licence(t)
  const inv = (await invoicesOf(t))[0].id
  await assert.rejects(s.markPaid(inv, { method: 'Cash' }, ACTOR), (e) => e.status === 422 && /signed copy/.test(e.message))
  await assert.rejects(s.markPaid(inv, { method: 'Cash', signedCopy: { name: 'x.pdf', data: Buffer.from('hello').toString('base64') } }, ACTOR), (e) => e.status === 422 && /must be a PDF/.test(e.message))
  assert.equal((await invoicesOf(t))[0].status, 'unpaid', 'nothing changed by the refused payments')
})

test('8.1: the contract PDF is required at creation', async () => {
  const t = await newCompany('contract')
  await assert.rejects(licence(t, { contractPdf: undefined }), (e) => e.status === 422 && /contract as a PDF/.test(e.message))
})

test('8.1: milestones must add up to the licence fee', async () => {
  const t = await newCompany('sum')
  await assert.rejects(licence(t, { milestones: [{ name: 'A', amount: 300 }, { name: 'B', amount: 600 }] }), (e) => e.status === 422 && /add up to 900/.test(e.message))
  assert.equal((await invoicesOf(t)).length, 0, 'nothing is stored when the milestones are wrong')
})

test('8.1: the issue date must be after today, and the first due date must not pass it', async () => {
  const t = await newCompany('dates')
  await assert.rejects(licence(t, { licenseIssueDate: day(0) }), (e) => e.status === 422)
  await assert.rejects(licence(t, { licenseIssueDate: day(3) }), (e) => e.status === 422 && /due date after the licence issue date/.test(e.message))
  assert.equal((await query(`SELECT count(*)::int AS n FROM billing_tiers WHERE tenant_id = $1`, [t])).rows[0].n, 0)
})

test('8.1: only the first milestone is invoiced at creation; the others are scheduled', async () => {
  const t = await newCompany('first')
  const tier = await licence(t)
  const inv = await invoicesOf(t)
  assert.equal(inv.length, 1)
  assert.equal(inv[0].amount, 300)
  const sum = await summary(tier)
  assert.deepEqual(sum.milestones.map((m) => m.status), ['unpaid', 'scheduled', 'scheduled'])
  assert.equal(sum.total, 3)
  assert.equal(sum.paidCount, 0)
})

test('8.3: the next milestone cannot be scheduled until the previous one is paid', async () => {
  const t = await newCompany('order')
  const tier = await licence(t)
  const second = (await summary(tier)).milestones[1].id
  await assert.rejects(s.scheduleMilestone(second, { sendOn: day(1) }, ACTOR), (e) => e.status === 409 && /previous milestone must be paid/.test(e.message))
})

test('8.3: marking a milestone paid asks for the next send date; rebalance keeps the total and the last milestone fixed', async () => {
  const t = await newCompany('rebalance')
  const tier = await licence(t)
  const first = (await summary(tier)).milestones[0]
  const paid = await s.markPaid((await invoicesOf(t))[0].id, { method: 'Bank Transfer', reference: 'REF-1', signedCopy: PDF }, ACTOR)
  assert.equal(paid.license.paidCount, 1)
  assert.equal(paid.license.needsNextDate, true)
  assert.equal(paid.license.nextMilestone.name, 'Delivery')
  assert.equal(first.status, 'unpaid')

  const second = paid.license.nextMilestone.id
  const third = (await summary(tier)).milestones[2]
  // The others cannot add up to more than the fee (300 paid + 800 leaves nothing for the last milestone).
  await assert.rejects(s.scheduleMilestone(second, { sendOn: day(1), amounts: [{ id: second, amount: 800 }] }, ACTOR), (e) => e.status === 422 && /leaves nothing/.test(e.message))
  // The last milestone is the remainder and cannot be typed in.
  await assert.rejects(s.scheduleMilestone(second, { sendOn: day(1), amounts: [{ id: third.id, amount: 200 }] }, ACTOR), (e) => e.status === 422 && /last milestone/.test(e.message))
  // Past dates and dates after the issue date are refused.
  await assert.rejects(s.scheduleMilestone(second, { sendOn: day(-1) }, ACTOR), (e) => e.status === 422 && /past/.test(e.message))
  await assert.rejects(s.scheduleMilestone(second, { sendOn: day(120) }, ACTOR), (e) => e.status === 422 && /after the licence issue date/.test(e.message))
  // Valid: the Delivery price rises to 450, and the last milestone becomes the remainder (1000 - 300 - 450 = 250).
  const ok = await s.scheduleMilestone(second, { sendOn: day(1), amounts: [{ id: second, amount: 450 }] }, ACTOR)
  const m2 = ok.milestones[1]
  assert.equal(m2.amount, 450)
  assert.equal(m2.sendOn, day(1))
  assert.equal(m2.status, 'scheduled', 'not issued until its send date')
  assert.equal(ok.milestones[2].amount, 250)
  assert.equal((await invoicesOf(t)).length, 1, 'no invoice before the send date')
})

test('8.3: a send date of today issues the milestone at once; the daily job issues a due send date', async () => {
  const t = await newCompany('issue')
  const tier = await licence(t)
  const [a, b, c] = (await summary(tier)).milestones
  await s.markPaid((await invoicesOf(t))[0].id, { method: 'Cash', signedCopy: PDF }, ACTOR)
  const todayRes = await s.scheduleMilestone(b.id, { sendOn: day(0), amounts: [{ id: b.id, amount: 400 }] }, ACTOR)
  assert.equal(todayRes.milestones[1].status, 'unpaid', 'issued at once')
  const inv = await invoicesOf(t)
  assert.equal(inv.length, 2)
  assert.equal(inv[1].amount, 400)

  await s.markPaid(inv[1].id, { method: 'Other' }, ACTOR)
  await s.scheduleMilestone(c.id, { sendOn: day(1) }, ACTOR)
  // The date comes: the daily job issues it.
  await query(`UPDATE billing_license_milestones SET send_on = (now() - interval '1 day')::date WHERE id = $1`, [c.id])
  await s.settleBilling()
  const after = await summary(tier)
  assert.equal(after.milestones[2].status, 'unpaid')
  assert.equal((await invoicesOf(t)).length, 3)
})

test('8.4: marking every milestone paid makes the licence Fully Paid, with no further prompt', async () => {
  const t = await newCompany('full')
  const tier = await licence(t)
  let result = await s.markPaid((await invoicesOf(t))[0].id, { method: 'Cash', signedCopy: PDF }, ACTOR)
  const next = result.license.nextMilestone.id
  await s.scheduleMilestone(next, { sendOn: day(0), amounts: [{ id: next, amount: 400 }] }, ACTOR)
  const inv = await invoicesOf(t)
  result = await s.markPaid(inv[1].id, { method: 'Cash' }, ACTOR)
  const last = (await summary(tier)).milestones[2].id
  await s.scheduleMilestone(last, { sendOn: day(0) }, ACTOR)
  const finalInv = await invoicesOf(t)
  result = await s.markPaid(finalInv[2].id, { method: 'Cash' }, ACTOR)
  assert.equal(result.license.fullyPaid, true)
  assert.equal(result.license.needsNextDate, false)
  assert.equal(result.license.nextMilestone, null)
  assert.equal(result.license.paidCount, 3)
})

test('8.4: a cancelled milestone invoice does not count as paid and its milestone goes back to unissued', async () => {
  const t = await newCompany('cancel')
  const tier = await licence(t)
  const inv = (await invoicesOf(t))[0]
  await s.cancelInvoice(inv.id, { reason: 'Issued in error' }, ACTOR)
  const sum = await summary(tier)
  assert.equal(sum.milestones[0].status, 'scheduled')
  assert.equal(sum.milestones[0].sendOn, null)
  assert.equal(sum.paidCount, 0)
})

test('8.4: after the issue date with a milestone unpaid, the licence is flagged incomplete', async () => {
  const t = await newCompany('incomplete')
  const tier = await licence(t)
  await query(`UPDATE billing_tiers SET license_issue_date = (now() - interval '1 day')::date WHERE id = $1`, [tier])
  assert.equal((await summary(tier)).incompleteAtIssueDate, true)
})

after(async () => {
  if (createdTenants.length) await query(`DELETE FROM tenants WHERE id = ANY($1::uuid[])`, [createdTenants])
  await pool.end()
})
