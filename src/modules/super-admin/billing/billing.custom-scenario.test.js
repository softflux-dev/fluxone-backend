// Custom plan scenarios as the Super Admin uses them: create with or without "Assign to this company now",
// assign on the next billing date, immediately, or on a chosen date, for higher and for lower limits.
// Run: node --test src/modules/super-admin/billing/billing.custom-scenario.test.js
// Creates companies named "TEST Scenario ..." and removes them at the end.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { query, pool } from '../../../config/db.js'
import * as s from './billing.service.js'

const stamp = Date.now().toString(36)
const ACTOR = 'Automated test'
const BASE = Object.fromEntries(s.LIMIT_KEYS.map((k) => [k, 10]))
const HIGHER = Object.fromEntries(s.LIMIT_KEYS.map((k) => [k, 20]))
const LOWER = Object.fromEntries(s.LIMIT_KEYS.map((k) => [k, 5]))
const dayOffset = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10)
const tenants = []
let n = 0

async function newCompany(label) {
  const { rows } = await query(`INSERT INTO tenants (name, slug) VALUES ($1, $2) RETURNING id`, [`TEST Scenario ${label}`, `test-scenario-${stamp}-${n++}`])
  tenants.push(rows[0].id)
  return rows[0].id
}

async function tierId(tenantId, name) {
  const { rows } = await query(`SELECT id FROM billing_tiers WHERE tenant_id = $1 AND name = $2`, [tenantId, name])
  return rows[0].id
}

async function makeCustom(tenantId, name, price, limits, assignNow) {
  await s.createCustomTier(tenantId, { name, price, billingCycle: 'monthly', limits, assignNow }, ACTOR)
  return tierId(tenantId, name)
}

const activeSub = async (t) => (await query(
  `SELECT id, tier_id AS "tierId", credit::float8 AS credit, adjusts_period AS adjusts FROM billing_subscriptions WHERE tenant_id = $1 AND status = 'active'`, [t])).rows[0] || null
const scheduledSub = async (t) => (await query(
  `SELECT id, tier_id AS "tierId", starts_at::date::text AS "startsOn", adjusts_period AS adjusts FROM billing_subscriptions WHERE tenant_id = $1 AND status = 'scheduled'`, [t])).rows[0] || null
const invoices = async (t) => (await query(
  `SELECT id, status, price::float8 AS amount, issue_date::text AS "issueDate", period_start::text AS "periodStart", period_end::text AS "periodEnd",
          items::text AS items FROM billing_invoices WHERE tenant_id = $1 ORDER BY created_at`, [t])).rows
const byStatus = async (t, status) => (await invoices(t)).filter((i) => i.status === status)
const dayAfter = (iso) => new Date(Date.parse(`${iso}T00:00:00Z`) + 86400000).toISOString().slice(0, 10)
const adjustments = async (t) => (await invoices(t)).filter((i) => i.items.includes('Plan change adjustment'))

// Runs the scheduled job as if the start date had come.
async function reachScheduledStart(t) {
  const sch = await scheduledSub(t)
  await query(`UPDATE billing_subscriptions SET starts_at = now() - interval '1 hour' WHERE id = $1`, [sch.id])
  await s.settleBilling()
}

after(async () => {
  if (tenants.length) await query(`DELETE FROM tenants WHERE id = ANY($1::uuid[])`, [tenants])
  await pool.end()
})

test('create with "Assign to this company now" unchecked only creates the custom plan', async () => {
  const t = await newCompany('unchecked')
  await makeCustom(t, 'Unchecked plan', 500, BASE, false)
  const tier = await query(`SELECT status, kind FROM billing_tiers WHERE tenant_id = $1 AND name = 'Unchecked plan'`, [t])
  assert.equal(tier.rows[0].kind, 'custom')
  assert.equal(tier.rows[0].status, 'active')
  assert.equal(await activeSub(t), null, 'no plan is assigned')
  assert.equal((await invoices(t)).length, 0, 'no invoice is created')
})

test('create with the checkbox checked assigns now: unpaid invoice today, upcoming invoice for the next cycle', async () => {
  const t = await newCompany('checked')
  const tier = await makeCustom(t, 'Checked plan', 500, BASE, true)
  const sub = await activeSub(t)
  assert.equal(sub.tierId, tier)
  const [unpaid] = await byStatus(t, 'unpaid')
  const [upcoming] = await byStatus(t, 'upcoming')
  assert.ok(unpaid, 'the first invoice is unpaid and issued now')
  assert.ok(upcoming, 'the next invoice is upcoming')
  assert.equal(unpaid.amount, 500)
  assert.equal(upcoming.periodStart, dayAfter(unpaid.periodEnd), 'upcoming covers the cycle right after the first one')
  assert.equal(upcoming.issueDate, upcoming.periodStart, 'upcoming is issued on its period start')
})

test('assign on the next billing date: nothing is invoiced until that date, then the new plan invoices', async () => {
  const t = await newCompany('next billing')
  await makeCustom(t, 'Current plan', 500, BASE, true)
  const nextPlan = await makeCustom(t, 'Next plan', 900, HIGHER, false)
  const current = await activeSub(t)
  const currentUpcoming = (await byStatus(t, 'upcoming'))[0]
  await s.assignPlan(t, nextPlan, ACTOR)

  const sch = await scheduledSub(t)
  assert.ok(sch, 'the new plan is scheduled')
  assert.equal(sch.tierId, nextPlan)
  assert.equal(sch.startsOn, currentUpcoming.periodStart, 'it starts on the current plan\'s next billing date')
  assert.equal(current.tierId !== nextPlan, true)
  assert.equal((await byStatus(t, 'upcoming')).length, 0, 'the current upcoming invoice is replaced, nothing new is shown yet')
  assert.equal((await invoices(t)).filter((i) => i.amount === 900).length, 0, 'the new plan is not invoiced before its date')

  await reachScheduledStart(t)
  const active = await activeSub(t)
  assert.equal(active.tierId, nextPlan, 'the new plan is active on its date')
  const issued = (await invoices(t)).filter((i) => i.amount === 900 && i.status === 'unpaid')
  assert.equal(issued.length, 1, 'the new plan issues its first invoice on the date')
  const upcoming = await byStatus(t, 'upcoming')
  assert.equal(upcoming.length, 1, 'and its upcoming invoice for the cycle after')
  assert.equal(upcoming[0].amount, 900)
  assert.equal(upcoming[0].periodStart, dayAfter(issued[0].periodEnd), 'upcoming starts the cycle right after the first invoice')
})

test('immediately, higher limits and price: plan changes now and the difference is invoiced now', async () => {
  const t = await newCompany('immediate higher')
  await makeCustom(t, 'Base', 500, BASE, true)
  const higher = await makeCustom(t, 'Higher now', 1500, HIGHER, false)
  await s.assignPlan(t, higher, ACTOR, { immediate: true })
  assert.equal((await activeSub(t)).tierId, higher, 'the new plan is active now')
  assert.equal(await scheduledSub(t), null)
  const adj = await adjustments(t)
  assert.equal(adj.length, 1, 'one adjustment invoice')
  assert.ok(adj[0].amount > 0, `the difference is charged now (PKR ${adj[0].amount})`)
  assert.equal(adj[0].status, 'unpaid')
  assert.equal((await byStatus(t, 'upcoming')).length, 1, 'the new plan has its upcoming invoice')
})

test('immediately, lower limits and price: plan changes now and the difference is kept as credit, nothing charged', async () => {
  const t = await newCompany('immediate lower')
  await makeCustom(t, 'Base', 500, BASE, true)
  const lower = await makeCustom(t, 'Lower now', 300, LOWER, false)
  await s.assignPlan(t, lower, ACTOR, { immediate: true })
  assert.equal((await activeSub(t)).tierId, lower, 'the new plan is active now')
  const sub = await activeSub(t)
  assert.ok(sub.credit > 0, `the difference is kept as credit (PKR ${sub.credit})`)
  assert.equal((await adjustments(t)).filter((i) => i.amount > 0).length, 0, 'nothing is charged now')
})

test('chosen date, higher limits and price: the change is scheduled, then the adjustment is invoiced on that date', async () => {
  const t = await newCompany('chosen higher')
  await makeCustom(t, 'Base', 500, BASE, true)
  const higher = await makeCustom(t, 'Higher later', 1500, HIGHER, false)
  await s.assignPlan(t, higher, ACTOR, { startsAt: new Date(Date.now() + 5 * 86400000).toISOString() })
  assert.ok(await scheduledSub(t), 'scheduled for the chosen date')
  assert.equal((await adjustments(t)).length, 0, 'no adjustment before the date')
  await reachScheduledStart(t)
  assert.equal((await activeSub(t)).tierId, higher)
  const adj = await adjustments(t)
  assert.equal(adj.length, 1)
  assert.ok(adj[0].amount > 0, `the difference is charged on the chosen date (PKR ${adj[0].amount})`)
})

test('chosen date, lower limits and price: the change is scheduled, and the difference becomes credit on that date', async () => {
  const t = await newCompany('chosen lower')
  await makeCustom(t, 'Base', 500, BASE, true)
  const lower = await makeCustom(t, 'Lower later', 300, LOWER, false)
  await s.assignPlan(t, lower, ACTOR, { startsAt: new Date(Date.now() + 5 * 86400000).toISOString() })
  assert.ok(await scheduledSub(t), 'scheduled for the chosen date')
  await reachScheduledStart(t)
  assert.equal((await activeSub(t)).tierId, lower)
  assert.ok((await activeSub(t)).credit > 0, 'the difference is kept as credit from the chosen date')
  assert.equal((await adjustments(t)).filter((i) => i.amount > 0).length, 0, 'nothing is charged')
})
