// Enterprise White-Label License, milestone payments (Flow 8.1, 8.3, 8.4). Run alone:
//   node --test --test-concurrency=1 src/modules/super-admin/billing/billing.license.test.js
// Creates test companies named "TEST Licence ..." and removes them at the end.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { query, pool } from '../../../config/db.js'
import * as s from './billing.service.js'
import { overLimitState, activeLimits } from './billing.usage.js'
import { invoicePdf } from './billing.pdf.js'
import { companyOverview } from './billing.company.js'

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
    milestones: MILESTONES, contractPdf: PDF, ndaPdf: PDF, ...overrides,
  }, ACTOR)
  const { rows } = await query(`SELECT id FROM billing_tiers WHERE tenant_id = $1 AND kind = 'enterprise'`, [tenantId])
  return rows[0].id
}

const summary = (tierId) => s.licenseSummary({ query }, tierId)
const invoicesOf = async (tenantId) => (await query(
  `SELECT id, status, price::float8 AS amount, invoice_type AS type FROM billing_invoices WHERE tenant_id = $1 AND invoice_type = 'enterprise' ORDER BY created_at`,
  [tenantId])).rows

test('8.3: the first milestone cannot be marked paid without the signed contract and signed NDA; a non-PDF name is refused', async () => {
  const t = await newCompany('signed')
  await licence(t)
  const inv = (await invoicesOf(t))[0].id
  await assert.rejects(s.markPaid(inv, { method: 'Cash' }, ACTOR), (e) => e.status === 422 && /signed contract and the signed NDA/.test(e.message))
  await assert.rejects(s.markPaid(inv, { method: 'Cash', signedContract: { name: 'x.txt', data: Buffer.from('hello').toString('base64') }, signedNda: PDF }, ACTOR), (e) => e.status === 422 && /must be a PDF/.test(e.message))
  assert.equal((await invoicesOf(t))[0].status, 'unpaid', 'nothing changed by the refused payments')
})

test('8.1: the contract and the NDA are both required at creation', async () => {
  const t = await newCompany('contract')
  await assert.rejects(licence(t, { contractPdf: undefined }), (e) => e.status === 422 && /contract as a PDF/.test(e.message))
  await assert.rejects(licence(t, { ndaPdf: undefined }), (e) => e.status === 422 && /NDA as a PDF/.test(e.message))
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
  const paid = await s.markPaid((await invoicesOf(t))[0].id, { method: 'Bank Transfer', reference: 'REF-1', signedContract: PDF, signedNda: PDF }, ACTOR)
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
  await s.markPaid((await invoicesOf(t))[0].id, { method: 'Cash', signedContract: PDF, signedNda: PDF }, ACTOR)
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
  let result = await s.markPaid((await invoicesOf(t))[0].id, { method: 'Cash', signedContract: PDF, signedNda: PDF }, ACTOR)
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

// ---- Flow 8.2: existing company, effective date --------------------------------------------

const ALL_LIMITS = Object.fromEntries(s.LIMIT_KEYS.map((k) => [k, 10]))
async function paidStandardPlan(tenantId, name = 'TEST Licence paid plan') {
  await s.createCustomTier(tenantId, { name, price: 100, billingCycle: 'monthly', limits: ALL_LIMITS }, ACTOR)
  const { rows } = await query(`SELECT id FROM billing_tiers WHERE tenant_id = $1 AND name = $2`, [tenantId, name])
  await s.assignPlan(tenantId, rows[0].id, ACTOR)
  return rows[0].id
}
const subStatus = async (tenantId, status) => (await query(
  `SELECT id, tier_kind AS kind, starts_at AS "startsAt" FROM billing_subscriptions WHERE tenant_id = $1 AND status = $2`, [tenantId, status])).rows[0] || null

test('8.2: next billing cycle: the current plan stays, the licence starts at the billing date, and its Upcoming invoice is cancelled', async () => {
  const t = await newCompany('next cycle')
  await paidStandardPlan(t)
  const upcoming = (await query(`SELECT count(*)::int AS n FROM billing_invoices WHERE tenant_id = $1 AND status = 'upcoming'`, [t])).rows[0].n
  assert.equal(upcoming, 1, 'the plan has an upcoming invoice')
  await s.createEnterpriseLicense(t, {
    fee: 1000, licenseName: 'TEST Licence next', productName: 'White Label', licenseIssueDate: day(120),
    milestones: MILESTONES, contractPdf: PDF, ndaPdf: PDF, effectiveFrom: 'next_cycle',
  }, ACTOR)
  assert.equal((await subStatus(t, 'active')).kind, 'custom', 'the current plan is still in force')
  const waiting = await subStatus(t, 'scheduled')
  assert.equal(waiting.kind, 'enterprise')
  assert.equal((await invoicesOf(t)).length, 0, 'nothing invoiced before the start')

  // The billing date comes: the licence starts, the old upcoming invoice is cancelled, the first milestone is issued.
  await query(`UPDATE billing_subscriptions SET starts_at = now() - interval '1 hour' WHERE id = $1`, [waiting.id])
  await s.settleBilling()
  assert.equal((await subStatus(t, 'active')).kind, 'enterprise')
  const cancelled = (await query(`SELECT count(*)::int AS n FROM billing_invoices WHERE tenant_id = $1 AND status = 'cancelled' AND reason = 'Licence started'`, [t])).rows[0].n
  assert.equal(cancelled, 1)
  const ent = await invoicesOf(t)
  assert.equal(ent.length, 1)
  assert.equal(ent[0].amount, 300, 'the first milestone is invoiced')
  assert.equal((await query(`SELECT count(*)::int AS n FROM billing_invoices WHERE tenant_id = $1 AND status = 'upcoming'`, [t])).rows[0].n, 0, 'no recurring invoices')
})

test('8.2: chosen time must be in the future, and the licence issue date must be after the start', async () => {
  const t = await newCompany('chosen')
  await paidStandardPlan(t)
  const base = { fee: 1000, licenseName: 'TEST Licence chosen', productName: 'White Label', milestones: MILESTONES, contractPdf: PDF, ndaPdf: PDF, effectiveFrom: 'chosen' }
  const past = new Date(Date.now() - 3600000).toISOString()
  await assert.rejects(s.createEnterpriseLicense(t, { ...base, licenseIssueDate: day(120), startsAt: past }, ACTOR), (e) => e.status === 422 && /in the future/.test(e.message))
  const soon = new Date(Date.now() + 2 * 86400000).toISOString()
  await assert.rejects(s.createEnterpriseLicense(t, { ...base, licenseIssueDate: day(1), startsAt: soon }, ACTOR), (e) => e.status === 422 && /after the start date/.test(e.message))
  await s.createEnterpriseLicense(t, { ...base, licenseIssueDate: day(120), startsAt: soon }, ACTOR)
  const waiting = await subStatus(t, 'scheduled')
  assert.equal(new Date(waiting.startsAt).toISOString(), soon)
  assert.equal((await subStatus(t, 'active')).kind, 'custom')
})

test('8.1 limits: numeric limits are stored and enforced once the licence is live', async () => {
  const t = await newCompany('limits')
  const limits = Object.fromEntries(s.LIMIT_KEYS.map((k) => [k, { unlimited: true }]))
  limits.maxBranches = { value: 1 }
  const tier = await licence(t, { limits })
  const stored = (await query(`SELECT limits FROM billing_tiers WHERE id = $1`, [tier])).rows[0].limits
  assert.deepEqual(stored.maxBranches, { value: 1 })
  assert.deepEqual(stored.maxProducts, { unlimited: true })
  for (let i = 0; i < 3; i++) await query(`INSERT INTO branches (tenant_id, name) VALUES ($1, $2)`, [t, `Limit branch ${i}`])
  await s.markPaid((await invoicesOf(t))[0].id, { method: 'Cash', signedContract: PDF, signedNda: PDF }, ACTOR)
  const state = await overLimitState(t)
  assert.ok(state.keys.some((k) => k.key === 'maxBranches'), 'over the numeric limit, so the 48-hour window starts')
})

test('8.1 unlimited: no limit is enforced on a licence with unlimited limits', async () => {
  const t = await newCompany('unlimited')
  await licence(t)
  for (let i = 0; i < 3; i++) await query(`INSERT INTO branches (tenant_id, name) VALUES ($1, $2)`, [t, `Free branch ${i}`])
  await s.markPaid((await invoicesOf(t))[0].id, { method: 'Cash', signedContract: PDF, signedNda: PDF }, ACTOR)
  assert.equal((await overLimitState(t)).keys.length, 0)
})

test('8.1: the invoice carries the full payment schedule, and the PDF renders', async () => {
  const t = await newCompany('pdf')
  await licence(t)
  const inv = await s.getInvoice((await invoicesOf(t))[0].id)
  assert.equal(inv.licenseSchedule.milestones.length, 3)
  assert.deepEqual(inv.licenseSchedule.milestones.map((m) => m.amount), [300, 400, 300])
  assert.equal(inv.licenseSchedule.fee, 1000)
  const pdf = await invoicePdf({ ...inv, support: { supportEmail: 'a@b.c', supportPhone: '' } })
  assert.equal(pdf.subarray(0, 4).toString(), '%PDF')
  assert.ok(pdf.length > 1000)
})

test('8.4: fully paid sends one confirmation; the incomplete reminder is queued once after the issue date', async () => {
  const t = await newCompany('notices')
  const tier = await licence(t, { milestones: [{ name: 'Whole', amount: 1000 }] })
  await s.markPaid((await invoicesOf(t))[0].id, { method: 'Cash', signedContract: PDF, signedNda: PDF }, ACTOR)
  const paidNotes = (await query(`SELECT count(*)::int AS n FROM billing_notifications WHERE tenant_id = $1 AND template = 'licence_fully_paid'`, [t])).rows[0].n
  assert.equal(paidNotes, 1)

  const u = await newCompany('incomplete')
  const t2 = await licence(u)
  await query(`UPDATE billing_tiers SET license_issue_date = (now() - interval '1 day')::date WHERE id = $1`, [t2])
  await s.settleBilling()
  await s.settleBilling()
  const reminders = (await query(`SELECT count(*)::int AS n FROM billing_notifications WHERE tenant_id = $1 AND template = 'licence_incomplete'`, [u])).rows[0].n
  assert.equal(reminders, 1, 'reminded once, not on every run')
})

test('Company Admin view: the plan card shows the licence, its schedule and progress; no next billing date', async () => {
  const t = await newCompany('company view')
  const tier = await licence(t)
  await s.markPaid((await invoicesOf(t))[0].id, { method: 'Cash', signedContract: PDF, signedNda: PDF }, ACTOR)
  const view = await companyOverview(t)
  assert.equal(view.plan.type, 'Enterprise License')
  assert.equal(view.plan.nextBillingDate, null, 'one-time licence: no next billing date')
  assert.equal(view.plan.license.paidCount, 1)
  assert.equal(view.plan.license.total, 3)
  // The second milestone has no send date until the Super Admin sets one, so it is still not issued.
  assert.deepEqual(view.plan.license.milestones.map((m) => m.status), ['paid', 'scheduled', 'scheduled'])
  assert.deepEqual(view.plan.license.files, { contract: true, nda: true, signedContract: true, signedNda: true })
  assert.match(view.plan.license.licenceId, /^LIC-/)
  assert.equal(view.plan.license.fullyPaid, false)
  assert.equal(view.plan.license.milestones[0].invoiceDisplayId !== null, true)
  assert.ok(tier)
})

test('Company Admin view: an incomplete licence shows the amber banner after its issue date', async () => {
  const t = await newCompany('company banner')
  const tier = await licence(t)
  await query(`UPDATE billing_tiers SET license_issue_date = (now() - interval '1 day')::date WHERE id = $1`, [tier])
  const view = await companyOverview(t)
  assert.ok(view.banners.some((b) => /incomplete at the licence issue date/.test(b.text)))
})

// ---- Flow 8.1 Add Company, 8.4 reminders, 8.6 edits, limits on the server --------------------

import { withTransaction } from '../../../config/db.js'
import { assertWithinLimit } from './billing.usage.js'

test('8.1 Add Company: the company and its licence are saved together, or neither is', async () => {
  const bad = `TEST Licence atomic refused ${stamp}`
  await assert.rejects(withTransaction(async (client) => {
    const { rows } = await client.query(`INSERT INTO tenants (name, slug) VALUES ($1, $2) RETURNING id`, [bad, `${stamp}-refused`])
    await s.createEnterpriseLicenseIn(client, rows[0].id, { fee: 0, licenseName: 'x', productName: 'x', licenseIssueDate: day(90), milestones: MILESTONES, contractPdf: PDF, ndaPdf: PDF }, ACTOR)
  }), (e) => e.status === 422)
  assert.equal((await query(`SELECT count(*)::int AS n FROM tenants WHERE name = $1`, [bad])).rows[0].n, 0, 'a refused licence leaves no company behind')

  const good = `TEST Licence atomic saved ${stamp}`
  const t = await withTransaction(async (client) => {
    const { rows } = await client.query(`INSERT INTO tenants (name, slug) VALUES ($1, $2) RETURNING id`, [good, `${stamp}-saved`])
    await s.createEnterpriseLicenseIn(client, rows[0].id, { fee: 1000, licenseName: 'TEST Licence atomic', productName: 'White Label', licenseIssueDate: day(90), milestones: MILESTONES, contractPdf: PDF, ndaPdf: PDF }, ACTOR)
    return rows[0].id
  })
  createdTenants.push(t)
  assert.equal((await query(`SELECT count(*)::int AS n FROM billing_tiers WHERE tenant_id = $1 AND kind = 'enterprise'`, [t])).rows[0].n, 1)
  assert.equal((await invoicesOf(t)).length, 1, 'the first milestone is invoiced at once')
  assert.equal((await query(`SELECT count(*)::int AS n FROM billing_license_files WHERE tenant_id = $1 AND kind = 'contract'`, [t])).rows[0].n, 1)
})

test('8.6: a live licence is edited (name, branding, delivery, limits, notes), and the edit is logged', async () => {
  const t = await newCompany('edit')
  const tier = await licence(t)
  const before = await summary(tier)
  const first = before.milestones[0]
  const limits = Object.fromEntries(s.LIMIT_KEYS.map((k) => [k, { unlimited: true }]))
  limits.maxBranches = { value: 2 }
  const after = await s.updateLicense(tier, {
    licenseName: 'TEST Licence renamed', productName: 'New Product', deliveryType: 'source_code', limits,
    notes: [{ id: first.id, note: 'Handover in May' }],
  }, ACTOR)
  assert.equal(after.name, 'TEST Licence renamed')
  assert.equal(after.whiteLabel.productName, 'New Product')
  assert.equal(after.deliveryType, 'source_code')
  assert.equal(after.milestones[0].note, 'Handover in May')
  const stored = (await query(`SELECT limits FROM billing_tiers WHERE id = $1`, [tier])).rows[0].limits
  assert.deepEqual(stored.maxBranches, { value: 2 })
  const log = (await query(`SELECT count(*)::int AS n FROM billing_audit_log WHERE action = 'Licence edited' AND target_id = $1`, [tier])).rows[0].n
  assert.equal(log, 1, 'the edit is logged')
})

test('E16: a fee change rebalances the unissued milestones; the issued invoice keeps its amount', async () => {
  const t = await newCompany('fee')
  const tier = await licence(t) // 1000: Advance 300 issued; Delivery 400 and Final handover 300 unissued
  const issuedBefore = (await invoicesOf(t))[0].amount
  let v = await s.updateLicense(tier, { fee: 1200 }, ACTOR)
  assert.equal(v.fee, 1200)
  assert.deepEqual(v.milestones.map((m) => m.amount), [300, 400, 500], 'the last unissued milestone takes the difference')
  assert.equal((await invoicesOf(t))[0].amount, issuedBefore, 'the issued invoice is never changed')

  await assert.rejects(s.updateLicense(tier, { fee: 700 }, ACTOR), (e) => e.status === 422 && /leave nothing/.test(e.message))
  await assert.rejects(s.updateLicense(tier, { fee: 250 }, ACTOR), (e) => e.status === 422 && /already total/.test(e.message))

  const delivery = (await summary(tier)).milestones[1].id
  v = await s.updateLicense(tier, { fee: 1200, amounts: [{ id: delivery, amount: 600 }] }, ACTOR)
  assert.deepEqual(v.milestones.map((m) => m.amount), [300, 600, 300])
  assert.equal(v.milestones.reduce((sum, m) => sum + m.amount, 0), 1200, 'the milestones add up to the fee')
})

test('8.4: a milestone invoice gets its reminders: 7 and 1 days before due, due today, and overdue on day 1', async () => {
  const t = await newCompany('reminders')
  await licence(t)
  const inv = (await invoicesOf(t))[0].id
  const templates = async () => (await query(`SELECT template FROM billing_notifications WHERE invoice_id = $1`, [inv])).rows.map((r) => r.template)
  await query(`UPDATE billing_invoices SET due_date = CURRENT_DATE + 7 WHERE id = $1`, [inv])
  await s.settleBilling()
  assert.ok((await templates()).includes('upcoming'), '7 days before due')
  await query(`UPDATE billing_invoices SET due_date = CURRENT_DATE WHERE id = $1`, [inv])
  await s.settleBilling()
  assert.ok((await templates()).includes('due_today'), 'on the due date')
  await query(`UPDATE billing_invoices SET due_date = CURRENT_DATE - 1 WHERE id = $1`, [inv])
  await s.settleBilling()
  assert.ok((await templates()).includes('overdue'), 'overdue on day 1')
  assert.equal((await query(`SELECT status FROM billing_invoices WHERE id = $1`, [inv])).rows[0].status, 'overdue')
})

test('Company Admin badge data: the licence carries the company name, licence ID and product name', async () => {
  const t = await newCompany('badge')
  await licence(t)
  const view = await companyOverview(t)
  assert.equal(view.plan.license.companyName, `TEST Licence badge`)
  assert.match(view.plan.license.licenceId, /^LIC-/)
  assert.equal(view.plan.license.productName, 'White Label')
})

test('8.1 limits on the server: a branch beyond the licence limit is refused; a limit left unlimited is not', async () => {
  const t = await newCompany('server limit')
  const limits = Object.fromEntries(s.LIMIT_KEYS.map((k) => [k, { unlimited: true }]))
  limits.maxBranches = { value: 1 }
  await licence(t, { limits })
  // The licence is in force once its first milestone is paid (the pending-payment rule), so the limit applies from then.
  await s.markPaid((await invoicesOf(t))[0].id, { method: 'Cash', signedContract: PDF, signedNda: PDF }, ACTOR)
  await query(`INSERT INTO branches (tenant_id, name) VALUES ($1, $2)`, [t, 'Only branch'])
  await assert.rejects(assertWithinLimit(t, 'maxBranches'), (e) => e.status >= 400)
  await assert.doesNotReject(assertWithinLimit(t, 'maxProducts'))
})


// ---- Flow 8 documents (NDA added) and the branch-based role limits ---------------------------

test('Documents: the contract and the NDA are stored at creation; both signed copies are stored with the first payment', async () => {
  const t = await newCompany('documents')
  const tier = await licence(t)
  const before = await query(`SELECT kind FROM billing_license_files WHERE tier_id = $1 ORDER BY kind`, [tier])
  assert.deepEqual(before.rows.map((r) => r.kind), ['contract', 'nda'])
  await assert.rejects(s.markPaid((await invoicesOf(t))[0].id, { method: 'Cash', signedContract: PDF }, ACTOR), (e) => e.status === 422 && /signed NDA/.test(e.message), 'the signed NDA is required too')
  assert.equal((await invoicesOf(t))[0].status, 'unpaid', 'nothing is paid until both are uploaded')
  await s.markPaid((await invoicesOf(t))[0].id, { method: 'Cash', signedContract: PDF, signedNda: PDF }, ACTOR)
  const after = await query(`SELECT kind FROM billing_license_files WHERE tier_id = $1 ORDER BY kind`, [tier])
  assert.deepEqual(after.rows.map((r) => r.kind), ['contract', 'nda', 'signed_contract', 'signed_nda'])
})

test('Documents: a PDF is accepted without a content check, but the upload must be a PDF file of 5 MB or less', async () => {
  const t = await newCompany('pdf rules')
  const big = { name: 'big.pdf', data: Buffer.alloc(5 * 1024 * 1024 + 1, 1).toString('base64') }
  await assert.rejects(licence(t, { contractPdf: big }), (e) => e.status === 422 && /5 MB/.test(e.message))
  await assert.rejects(licence(t, { ndaPdf: { name: 'nda.docx', data: PDF.data } }), (e) => e.status === 422 && /must be a PDF/.test(e.message))
  // The content is not checked: any bytes in a .pdf file are accepted.
  await licence(t, { contractPdf: { name: 'contract.pdf', data: Buffer.from('not really a pdf').toString('base64') } })
})

test('Limits: branch managers and inventory managers follow the branch limit, whatever is typed', () => {
  const all = Object.fromEntries(s.LIMIT_KEYS.map((k) => [k, { unlimited: true }]))
  const two = s.normalizeLimits({ ...all, maxBranches: { value: 2 }, maxBranchManagers: { value: 9 }, maxInventoryManagers: { value: 0 } })
  assert.deepEqual(two.maxBranchManagers, { value: 2 })
  assert.deepEqual(two.maxInventoryManagers, { value: 2 })
  const open = s.normalizeLimits({ ...all, maxBranches: { unlimited: true } })
  assert.deepEqual(open.maxBranchManagers, { unlimited: true })
  // Limits can be saved without typing the branch manager and inventory manager limits at all.
  const { maxBranchManagers, maxInventoryManagers, ...withoutRoles } = all
  assert.deepEqual(s.normalizeLimits({ ...withoutRoles, maxBranches: { value: 3 } }).maxInventoryManagers, { value: 3 })
})

test('Limits: an existing plan\'s branch manager limit is read from its branch limit', async () => {
  const t = await newCompany('derived read')
  const limits = Object.fromEntries(s.LIMIT_KEYS.map((k) => [k, { unlimited: true }]))
  limits.maxBranches = { value: 4 }
  limits.maxBranchManagers = { value: 1 } // an old stored value
  await licence(t, { limits })
  await s.markPaid((await invoicesOf(t))[0].id, { method: 'Cash', signedContract: PDF, signedNda: PDF }, ACTOR)
  const plan = await activeLimits(t)
  assert.deepEqual(plan.limits.maxBranchManagers, { value: 4 })
  assert.deepEqual(plan.limits.maxInventoryManagers, { value: 4 })
})

after(async () => {
  if (createdTenants.length) await query(`DELETE FROM tenants WHERE id = ANY($1::uuid[])`, [createdTenants])
  await pool.end()
})
