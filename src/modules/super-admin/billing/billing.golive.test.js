// Go-live rule against the real database: a plan is in force only once it is live.
// Live = its activation invoice is paid, or nothing is due when it starts (free, downgrade, no charge).
// Run: node --test src/modules/super-admin/billing/billing.golive.test.js
// Creates "TEST Go Live ..." companies and removes them at the end.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { query, pool } from '../../../config/db.js'
import * as s from './billing.service.js'
import { activeLimits, overLimitState } from './billing.usage.js'

const ACTOR = 'Automated test'
const stamp = Date.now().toString(36)
const created = []
const limits = (branches) => Object.fromEntries(s.LIMIT_KEYS.map((k) => [k, { value: k === 'maxBranches' ? branches : 10 }]))

async function company() {
  const { rows } = await query(`INSERT INTO tenants (name, slug) VALUES ($1, $2) RETURNING id`, [`TEST Go Live ${created.length}`, `test-golive-${stamp}-${created.length}`])
  created.push(rows[0].id)
  return rows[0].id
}
async function tierId(tenantId, name, price, branches) {
  await s.createCustomTier(tenantId, { name, price, billingCycle: price > 0 ? 'monthly' : null, limits: limits(branches) }, ACTOR)
  const { rows } = await query(`SELECT id FROM billing_tiers WHERE tenant_id = $1 AND name = $2`, [tenantId, name])
  return rows[0].id
}
const liveName = async (tenantId) => (await activeLimits(tenantId))?.plan ?? null
const liveBranches = async (tenantId) => (await activeLimits(tenantId))?.limits.maxBranches.value ?? null
async function activeActivationInvoice(tenantId) {
  const { rows } = await query(
    `SELECT activation_invoice_id AS id FROM billing_subscriptions WHERE tenant_id = $1 AND status = 'active'`, [tenantId])
  return rows[0]?.id || null
}
async function payActivation(tenantId) {
  const id = await activeActivationInvoice(tenantId)
  assert.ok(id, 'an activation invoice is waiting for payment')
  // The signed copy is only read for a licence's first milestone; other invoices ignore it.
  await s.markPaid(id, { method: 'Cash', signedContract: { name: 'signed-contract.pdf', data: Buffer.from('%PDF-1.4\n% signed\n').toString('base64') }, signedNda: { name: 'signed-nda.pdf', data: Buffer.from('%PDF-1.4\n% signed\n').toString('base64') } }, ACTOR)
}

after(async () => {
  if (created.length) await query(`DELETE FROM tenants WHERE id = ANY($1::uuid[])`, [created])
  await pool.end()
})

test('a new paid plan is not in force until its first invoice is paid', async () => {
  const t = await company()
  const a = await tierId(t, 'Live A', 100, 5)
  await s.assignPlan(t, a, ACTOR, { immediate: true })
  assert.equal(await liveName(t), null, 'nothing is in force before payment')
  await payActivation(t)
  assert.equal(await liveName(t), 'Live A')
})

test('a free plan is in force at once', async () => {
  const t = await company()
  const f = await tierId(t, 'Live Free', 0, 2)
  await s.assignPlan(t, f, ACTOR, { immediate: true })
  assert.equal(await liveName(t), 'Live Free')
})

test('an immediate upgrade keeps the old limits until its adjustment is paid', async () => {
  const t = await company()
  await s.assignPlan(t, await tierId(t, 'Up A', 100, 1), ACTOR, { immediate: true })
  await payActivation(t)
  await s.assignPlan(t, await tierId(t, 'Up B', 200, 5), ACTOR, { immediate: true })
  assert.equal(await liveName(t), 'Up A', 'old plan still in force')
  assert.equal(await liveBranches(t), 1)
  await payActivation(t)
  assert.equal(await liveName(t), 'Up B')
  assert.equal(await liveBranches(t), 5)
})

test('an immediate downgrade is in force at once, and the 48-hour clock starts now', async () => {
  const t = await company()
  await s.assignPlan(t, await tierId(t, 'Down A', 200, 5), ACTOR, { immediate: true })
  await payActivation(t)
  for (let i = 0; i < 3; i++) await query(`INSERT INTO branches (tenant_id, name) VALUES ($1, $2)`, [t, `Down branch ${i}`])
  await s.assignPlan(t, await tierId(t, 'Down B', 100, 1), ACTOR, { immediate: true })
  assert.equal(await liveName(t), 'Down B', 'downgrade is in force now (nothing to pay)')
  const state = await overLimitState(t)
  const since = state.keys.find((k) => k.key === 'maxBranches')?.since
  assert.ok(since, 'over the new branch limit, so the window started')
  assert.ok(Math.abs(Date.now() - new Date(since).getTime()) < 5 * 60 * 1000, 'the clock started now')
  assert.equal(state.blocked, false)
})

test('a next-cycle change is in force only from its date, once its invoice is paid', async () => {
  const t = await company()
  await s.assignPlan(t, await tierId(t, 'Cyc A', 100, 5), ACTOR, { immediate: true })
  await payActivation(t)
  await s.assignPlan(t, await tierId(t, 'Cyc B', 100, 1), ACTOR)
  for (let i = 0; i < 3; i++) await query(`INSERT INTO branches (tenant_id, name) VALUES ($1, $2)`, [t, `Cyc branch ${i}`])
  assert.equal(await liveName(t), 'Cyc A', 'before the billing date the old plan stays')
  assert.equal((await overLimitState(t)).keys.length, 0, 'no 48-hour window while the change is pending')

  // The billing date comes: the scheduled plan starts. Its invoice is not paid yet.
  await query(`UPDATE billing_subscriptions SET starts_at = now() - interval '1 hour' WHERE tenant_id = $1 AND status = 'scheduled'`, [t])
  // Tests never run the background settle (settleSoon is off under node --test), so run it here and wait for it.
  await s.settleBilling()
  assert.equal(await liveName(t), 'Cyc A', 'still the old plan until the new invoice is paid')
  assert.equal((await overLimitState(t)).keys.length, 0, 'still no window')

  await payActivation(t)
  assert.equal(await liveName(t), 'Cyc B')
  const state = await overLimitState(t)
  assert.ok(state.keys.some((k) => k.key === 'maxBranches'), 'the window starts when the new plan is paid')
})

test('a custom plan assigned on creation is in force once its first invoice is paid', async () => {
  const t = await company()
  await s.createCustomTier(t, { name: 'Now Paid', price: 100, billingCycle: 'monthly', limits: limits(3), assignNow: true }, ACTOR)
  assert.equal(await liveName(t), null, 'nothing is in force before payment')
  await payActivation(t)
  assert.equal(await liveName(t), 'Now Paid')
  assert.equal(await liveBranches(t), 3)
})

test('a free custom plan assigned on creation is in force at once', async () => {
  const t = await company()
  await s.createCustomTier(t, { name: 'Now Free', price: 0, limits: limits(2), assignNow: true }, ACTOR)
  assert.equal(await liveName(t), 'Now Free')
})

test('an enterprise license replaces the old limits once its invoice is paid', async () => {
  const t = await company()
  await s.assignPlan(t, await tierId(t, 'Before Ent', 100, 1), ACTOR, { immediate: true })
  await payActivation(t)
  const issue = new Date(Date.now() + 90 * 86400000).toISOString().slice(0, 10)
  await s.createEnterpriseLicense(t, { fee: 500, licenseName: 'Ent License', productName: 'White Label', licenseIssueDate: issue, contractPdf: { name: 'contract.pdf', data: Buffer.from('%PDF-1.4\n% contract\n').toString('base64') }, ndaPdf: { name: 'nda.pdf', data: Buffer.from('%PDF-1.4\n% nda\n').toString('base64') } }, ACTOR)
  assert.equal(await liveName(t), 'Before Ent', 'old plan still in force before payment')
  await payActivation(t)
  assert.equal(await liveName(t), 'Ent License')
  assert.deepEqual((await activeLimits(t)).limits.maxBranches, { unlimited: true })
})
