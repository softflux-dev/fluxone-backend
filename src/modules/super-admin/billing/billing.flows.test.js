// Billing flow tests against the real database (decisions D22 to D28, D31 to D36, D39 to D42).
// Run: node --test src/modules/super-admin/billing/billing.flows.test.js
// Creates test companies named "TEST Billing ..." and removes them at the end. Standard test tiers are deactivated.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { query, pool } from '../../../config/db.js'
import * as s from './billing.service.js'
import { overKeys } from './billing.usage.js'
import { companyOverview } from './billing.company.js'

const stamp = `${Date.now().toString(36)}`
const ACTOR = 'Automated test'
const LIMITS = Object.fromEntries(s.LIMIT_KEYS.map((k) => [k, 10]))
const dayOffset = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10)
const createdTenants = []
const createdStandard = []

async function newCompany(label) {
  const slug = `test-billing-${stamp}-${createdTenants.length}`
  const { rows } = await query(`INSERT INTO tenants (name, slug) VALUES ($1, $2) RETURNING id`, [`TEST Billing ${label}`, slug])
  createdTenants.push(rows[0].id)
  return rows[0].id
}

async function customTier(tenantId, name, price) {
  await s.createCustomTier(tenantId, { name, price, billingCycle: 'monthly', limits: LIMITS }, ACTOR)
  const { rows } = await query(`SELECT id FROM billing_tiers WHERE tenant_id = $1 AND name = $2`, [tenantId, name])
  return rows[0].id
}

async function activeSub(tenantId) {
  const { rows } = await query(
    `SELECT id, tier_id AS "tierId", status, starts_at AS "startsAt", credit::float8 AS credit, adjusts_period AS adjusts
     FROM billing_subscriptions WHERE tenant_id = $1 AND status = 'active'`, [tenantId])
  return rows[0] || null
}

async function scheduledSub(tenantId) {
  const { rows } = await query(
    `SELECT id, tier_id AS "tierId", starts_at AS "startsAt", adjusts_period AS adjusts
     FROM billing_subscriptions WHERE tenant_id = $1 AND status = 'scheduled'`, [tenantId])
  return rows[0] || null
}

async function invoices(tenantId) {
  const { rows } = await query(
    `SELECT id, status, price::float8 AS amount, issue_date::text AS "issueDate", paid_at AS "paidAt", items::text AS items, reason
     FROM billing_invoices WHERE tenant_id = $1 ORDER BY created_at`, [tenantId])
  return rows
}

const adjustments = async (tenantId) => (await invoices(tenantId)).filter((i) => i.items.includes('Plan change adjustment'))

// Moves a scheduled subscription's start and the upcoming invoice's issue date into the past, then runs the job.
async function fastForwardSchedule(tenantId) {
  const sch = await scheduledSub(tenantId)
  await query(`UPDATE billing_subscriptions SET starts_at = now() - interval '1 hour' WHERE id = $1`, [sch.id])
  await s.settleBilling()
}

async function fastForwardUpcoming(tenantId) {
  const sub = await activeSub(tenantId)
  await query(`UPDATE billing_invoices SET issue_date = (now() - interval '1 day')::date WHERE subscription_id = $1 AND status = 'upcoming'`, [sub.id])
  await s.settleBilling()
}

test('upgrade immediately: the difference is invoiced now and the new plan is active (D40)', async () => {
  const t = await newCompany('upgrade now')
  const a = await customTier(t, 'TEST A 100', 100)
  const b = await customTier(t, 'TEST B 250', 250)
  await s.assignPlan(t, a, ACTOR)
  await s.assignPlan(t, b, ACTOR, { immediate: true })
  const sub = await activeSub(t)
  assert.equal(sub.tierId, b)
  const adj = await adjustments(t)
  assert.equal(adj.length, 1)
  assert.equal(adj[0].amount, 150)
  assert.equal(adj[0].status, 'unpaid')
  assert.equal(adj[0].issueDate, dayOffset(0))
  assert.equal(sub.credit, 0)
  const up = (await invoices(t)).filter((i) => i.status === 'upcoming')
  assert.equal(up.length, 1, 'new plan has one upcoming invoice')
  assert.ok(up[0].items.includes('TEST B 250'))
})

test('downgrade immediately: nothing is charged, the difference becomes credit, and the next invoice uses it (D41)', async () => {
  const t = await newCompany('downgrade now')
  const a = await customTier(t, 'TEST A 100', 100)
  const b = await customTier(t, 'TEST B 250', 250)
  await s.assignPlan(t, b, ACTOR)
  const before = (await adjustments(t)).length
  await s.assignPlan(t, a, ACTOR, { immediate: true })
  assert.equal((await adjustments(t)).length, before, 'no charge when downgrading')
  assert.equal((await activeSub(t)).credit, 150)
  await fastForwardUpcoming(t)
  const issued = (await invoices(t)).find((i) => i.items.includes('TEST A 100') && (i.status === 'unpaid' || i.status === 'paid') && i.issueDate <= dayOffset(0))
  assert.ok(issued, 'next invoice issued')
  assert.equal(issued.amount, 0, 'credit covers the whole 100 price')
  assert.ok(issued.items.includes('Credit from plan change'))
  assert.equal((await activeSub(t)).credit, 50, 'remaining 50 carries to the following invoice')
})

test('next billing cycle: no charge or credit now; the new price starts at the next billing date (D22)', async () => {
  const t = await newCompany('next cycle')
  const a = await customTier(t, 'TEST A 100', 100)
  const b = await customTier(t, 'TEST B 250', 250)
  await s.assignPlan(t, a, ACTOR)
  const result = await s.assignPlan(t, b, ACTOR)
  assert.ok(result.scheduledFor, 'change is scheduled')
  assert.equal((await adjustments(t)).length, 0)
  assert.equal((await activeSub(t)).tierId, a, 'old plan still active until the date')
  await fastForwardSchedule(t)
  assert.equal((await activeSub(t)).tierId, b)
  assert.equal((await adjustments(t)).length, 0, 'no adjustment for a next-cycle change')
  const fresh = (await invoices(t)).find((i) => i.items.includes('TEST B 250') && i.status === 'unpaid')
  assert.ok(fresh, 'the new plan issues its own full invoice')
  assert.equal(fresh.amount, 250)
})

test('chosen date and time: the change applies at that time with the adjustment (D23)', async () => {
  const t = await newCompany('chosen time')
  const a = await customTier(t, 'TEST A 100', 100)
  const b = await customTier(t, 'TEST B 250', 250)
  await s.assignPlan(t, a, ACTOR)
  await s.assignPlan(t, b, ACTOR, { startsAt: new Date(Date.now() + 2 * 86400000).toISOString() })
  const sch = await scheduledSub(t)
  assert.ok(sch && sch.adjusts, 'scheduled with the adjustment rule')
  assert.equal((await adjustments(t)).length, 0, 'nothing charged before the chosen time')
  await fastForwardSchedule(t)
  assert.equal((await activeSub(t)).tierId, b)
  const adj = await adjustments(t)
  assert.equal(adj.length, 1)
  assert.equal(adj[0].amount, 150)
})

test('chosen date in the past is rejected (D34)', async () => {
  const t = await newCompany('past date')
  const a = await customTier(t, 'TEST A 100', 100)
  const b = await customTier(t, 'TEST B 250', 250)
  await s.assignPlan(t, a, ACTOR)
  await assert.rejects(
    s.assignPlan(t, b, ACTOR, { startsAt: new Date(Date.now() - 3600000).toISOString() }),
    (e) => e.status === 422,
  )
})

test('chosen date after the next billing date is rejected (D34)', async () => {
  const t = await newCompany('too late')
  const a = await customTier(t, 'TEST A 100', 100)
  const b = await customTier(t, 'TEST B 250', 250)
  await s.assignPlan(t, a, ACTOR)
  await assert.rejects(
    s.assignPlan(t, b, ACTOR, { startsAt: new Date(Date.now() + 120 * 86400000).toISOString() }),
    (e) => e.status === 422,
  )
})

test('free plan: the first invoice is Paid PKR 0 and no unpaid invoice is created (D32)', async () => {
  const t = await newCompany('free plan')
  const free = await s.createTier({ name: `TEST Free ${stamp}`, price: 0, limits: LIMITS }, ACTOR)
  createdStandard.push(free.id)
  await s.assignPlan(t, free.id, ACTOR)
  const inv = await invoices(t)
  assert.equal(inv.length, 1)
  assert.equal(inv[0].status, 'paid')
  assert.equal(inv[0].amount, 0)
  assert.ok(inv[0].paidAt)
})

test('cancel a scheduled change: the current plan continues and its upcoming invoice is restored (D35)', async () => {
  const t = await newCompany('cancel scheduled')
  const a = await customTier(t, 'TEST A 100', 100)
  const b = await customTier(t, 'TEST B 250', 250)
  await s.assignPlan(t, a, ACTOR)
  await s.assignPlan(t, b, ACTOR)
  assert.ok(await scheduledSub(t))
  await s.cancelScheduled(t, ACTOR)
  assert.equal(await scheduledSub(t), null)
  assert.equal((await activeSub(t)).tierId, a)
  const up = (await invoices(t)).filter((i) => i.status === 'upcoming')
  assert.equal(up.length, 1, 'upcoming invoice of the current plan is back')
  await assert.rejects(s.cancelScheduled(t, ACTOR), (e) => e.status === 409)
})

test('standard plan change always starts at the next billing cycle (rule: standard to standard)', async () => {
  const t = await newCompany('standard target')
  const a = await customTier(t, 'TEST A 100', 100)
  await s.assignPlan(t, a, ACTOR)
  const std = await s.createTier({ name: `TEST Std ${stamp}`, price: 50, billingCycle: 'monthly', limits: LIMITS }, ACTOR)
  createdStandard.push(std.id)
  await assert.rejects(s.assignPlan(t, std.id, ACTOR, { immediate: true }), (e) => e.status === 422)
  await assert.rejects(s.assignPlan(t, std.id, ACTOR, { startsAt: new Date(Date.now() + 3600000).toISOString() }), (e) => e.status === 422)
  await s.assignPlan(t, std.id, ACTOR)
  assert.ok(await scheduledSub(t), 'change is scheduled for the next billing cycle')
})

test('Flow 6: a tier edit reaches each company at its next billing cycle, not before', async () => {
  const t = await newCompany('tier edit')
  const tier = await s.createTier({ name: `TEST Edit ${stamp}`, price: 100, billingCycle: 'monthly', limits: LIMITS }, ACTOR)
  createdStandard.push(tier.id)
  await s.assignPlan(t, tier.id, ACTOR)
  const before = await invoices(t)
  const issued = before.find((i) => i.status === 'unpaid')
  const snap = async () => (await query(
    `SELECT price_snapshot::float8 AS price, limits_snapshot->'maxBranches'->>'value' AS branches, terms_effective_on::text AS "effectiveOn"
     FROM billing_subscriptions WHERE tenant_id = $1 AND status = 'active'`, [t])).rows[0]

  // Branch managers and inventory managers follow the branch limit, so the total cap is lifted for 20 branches.
  await s.updateTier(tier.id, { price: 150, limits: { ...LIMITS, maxBranches: 20, maxTotalEmployees: 'unlimited' } }, ACTOR)
  // Not yet: the company keeps its terms until its next billing cycle.
  const pending = await snap()
  assert.equal(pending.price, 100)
  assert.equal(pending.branches, '10')
  assert.ok(pending.effectiveOn, 'effective date is set')
  const change = await s.pendingTierChangeFor(t)
  assert.equal(change.kind, 'upgrade')
  assert.equal(change.effectiveOn, pending.effectiveOn)
  // The upcoming invoice shows the new price; the invoice already issued is unchanged.
  const upcoming = (await invoices(t)).find((i) => i.status === 'upcoming')
  assert.equal(upcoming.amount, 150)
  assert.equal((await invoices(t)).find((i) => i.id === issued.id).amount, 100)

  // At the effective date: the terms switch, the upcoming invoice is issued at the new price and a new one is created.
  await s.settleBilling(new Date(`${pending.effectiveOn}T00:30:00Z`))
  const applied = await snap()
  assert.equal(applied.price, 150)
  assert.equal(applied.branches, '20')
  assert.equal(await s.pendingTierChangeFor(t), null)
  const after = await invoices(t)
  assert.equal(after.find((i) => i.id === upcoming.id).status, 'unpaid')
  assert.equal(after.find((i) => i.status === 'upcoming').amount, 150)
})

test('Flow 6: an edit reverted before the cycle leaves nothing pending', async () => {
  const t = await newCompany('tier edit revert')
  const tier = await s.createTier({ name: `TEST Revert ${stamp}`, price: 80, billingCycle: 'monthly', limits: LIMITS }, ACTOR)
  createdStandard.push(tier.id)
  await s.assignPlan(t, tier.id, ACTOR)
  await s.updateTier(tier.id, { price: 90 }, ACTOR)
  assert.ok(await s.pendingTierChangeFor(t))
  await s.updateTier(tier.id, { price: 80 }, ACTOR)
  assert.equal(await s.pendingTierChangeFor(t), null)
})

test('an immediate plan change adjustment is due in 48 hours (option B)', async () => {
  const t = await newCompany('adjust due')
  const a = await customTier(t, 'TEST A 100', 100)
  const b = await customTier(t, 'TEST B 250', 250)
  await s.assignPlan(t, a, ACTOR)
  await s.assignPlan(t, b, ACTOR, { immediate: true })
  const { rows: [adj] } = await query(
    `SELECT issue_date::text AS issue, due_date::text AS due FROM billing_invoices WHERE tenant_id = $1 AND items::text LIKE '%Plan change adjustment%'`, [t])
  const days = Math.round((Date.parse(adj.due) - Date.parse(adj.issue)) / 86400000)
  assert.equal(days, 2)
})

test('a free custom plan gets its own PKR 0 invoice, recorded as Paid', async () => {
  const t = await newCompany('free custom')
  const f = await customTier(t, 'TEST Free Custom', 0)
  await s.assignPlan(t, f, ACTOR)
  const inv = await invoices(t)
  assert.equal(inv.length, 1)
  assert.equal(inv[0].status, 'paid')
  assert.equal(inv[0].amount, 0)
})

test('tier edit review: counts the companies on the tier and those already above a new limit', async () => {
  const t = await newCompany('impact')
  const tier = await s.createTier({ name: `TEST Impact ${stamp}`, price: 60, billingCycle: 'monthly', limits: LIMITS }, ACTOR)
  createdStandard.push(tier.id)
  await s.assignPlan(t, tier.id, ACTOR)
  const r = await s.tierEditImpact(tier.id, { limits: { ...LIMITS, maxBranches: 0 } })
  assert.equal(r.companies, 1)
  assert.equal(r.overLimit, 0, 'no branches yet, so nothing is above the new limit')
  assert.equal(r.changed, true)
})

// Flow 7: activate, deactivate and delete a tier, and the default tier.
async function stdTier(name, price) {
  const tier = await s.createTier({ name: `TEST ${name} ${stamp}`, price, billingCycle: 'monthly', limits: LIMITS }, ACTOR)
  createdStandard.push(tier.id)
  return tier
}

test('Flow 7.1: a tier with a current company cannot be deactivated', async () => {
  const t = await newCompany('flow7 current')
  const a = await stdTier('F7 current', 60)
  await s.assignPlan(t, a.id, ACTOR)
  await assert.rejects(s.setTierStatus(a.id, false, ACTOR), (e) => e.status === 409 && /used by 1 company/.test(e.message))
  assert.equal((await query('SELECT status FROM billing_tiers WHERE id = $1', [a.id])).rows[0].status, 'active')
})

test('Flow 7.1: a company with only a scheduled change to the tier blocks its deactivation', async () => {
  const t = await newCompany('flow7 scheduled')
  const first = await stdTier('F7 first', 60)
  const target = await stdTier('F7 target', 90)
  await s.assignPlan(t, first.id, ACTOR)
  await s.assignPlan(t, target.id, ACTOR) // next billing cycle: scheduled
  await assert.rejects(s.setTierStatus(target.id, false, ACTOR), (e) => e.status === 409)
})

test('Flow 7.2 and 7.3: an unused tier deactivates, cannot take a company, and activates again', async () => {
  const t = await newCompany('flow7 toggle')
  const unused = await stdTier('F7 unused', 70)
  await s.setTierStatus(unused.id, false, ACTOR)
  assert.equal((await query('SELECT status FROM billing_tiers WHERE id = $1', [unused.id])).rows[0].status, 'inactive')
  await assert.rejects(s.assignPlan(t, unused.id, ACTOR), (e) => e.status === 409)
  await s.setTierStatus(unused.id, true, ACTOR)
  assert.equal((await query('SELECT status FROM billing_tiers WHERE id = $1', [unused.id])).rows[0].status, 'active')
  const audit = (await query(`SELECT action FROM billing_audit_log WHERE target_id = $1 ORDER BY created_at`, [unused.id])).rows.map((r) => r.action)
  assert.deepEqual(audit.filter((a) => /activated|deactivated/.test(a)), ['Tier deactivated', 'Tier activated'])
})

test('Flow 7.4 and 7.5: a tier with history cannot be deleted; an unused tier can', async () => {
  const t = await newCompany('flow7 delete')
  const used = await stdTier('F7 used', 40)
  await s.assignPlan(t, used.id, ACTOR)
  await s.setTierStatus(used.id, false, ACTOR).catch(() => {})
  await assert.rejects(s.deleteTier(used.id, ACTOR), (e) => e.status === 409)
  const fresh = await stdTier('F7 fresh', 41)
  await s.deleteTier(fresh.id, ACTOR)
  assert.equal((await query('SELECT count(*)::int AS n FROM billing_tiers WHERE id = $1', [fresh.id])).rows[0].n, 0)
  const log = (await query(`SELECT count(*)::int AS n FROM billing_audit_log WHERE action = 'Tier deleted' AND target_id = $1`, [fresh.id])).rows[0].n
  assert.equal(log, 1, 'deletion is in the audit log')
})

test('Flow 7.6: the default tier cannot be deactivated or deleted, and an inactive tier cannot become default', async () => {
  const def = (await query('SELECT id FROM billing_tiers WHERE is_default AND kind = \'standard\' LIMIT 1')).rows[0].id
  await assert.rejects(s.setTierStatus(def, false, ACTOR), (e) => e.status === 409 && /default tier/.test(e.message))
  await assert.rejects(s.deleteTier(def, ACTOR), (e) => e.status === 409)
  const inactive = await stdTier('F7 inactive default', 45)
  await s.setTierStatus(inactive.id, false, ACTOR)
  await assert.rejects(s.setDefaultTier(inactive.id, ACTOR), (e) => e.status === 409)
})

test('Flow 6.5 and 6.6: a price rise is neutral, a price cut is good news (congratulations banner)', () => {
  const L = { maxBranches: 2 }
  const rise = s.describeTermsChange({ price: 100, billingCycle: 'monthly', limits: L }, { price: 150, billingCycle: 'monthly', limits: L })
  const cut = s.describeTermsChange({ price: 150, billingCycle: 'monthly', limits: L }, { price: 100, billingCycle: 'monthly', limits: L })
  assert.equal(rise.kind, 'price'); assert.equal(rise.good, false)
  assert.equal(cut.kind, 'price'); assert.equal(cut.good, true)
})

test('over-limit detection: only keys above their numeric limit count (D27 to D28 helper)', () => {
  const plan = { limits: { maxBranches: { value: 2 }, maxCashiers: { unlimited: true }, maxProducts: { value: 5 } } }
  assert.deepEqual(overKeys(plan, { maxBranches: 3, maxCashiers: 99, maxProducts: 5 }), ['maxBranches'])
  assert.deepEqual(overKeys(plan, { maxBranches: 2, maxCashiers: 0, maxProducts: 0 }), [])
})

test('D1: a tier edit reverted to the stored terms puts the stored price back on the upcoming invoice', async () => {
  const t = await newCompany('revert price')
  const tier = await s.createTier({ name: `TEST Revert price ${stamp}`, price: 100, billingCycle: 'monthly', limits: LIMITS }, ACTOR)
  createdStandard.push(tier.id)
  await s.assignPlan(t, tier.id, ACTOR)
  const upcomingAmount = async () => (await invoices(t)).find((i) => i.status === 'upcoming').amount
  await s.updateTier(tier.id, { price: 150, limits: LIMITS }, ACTOR)
  assert.equal(await upcomingAmount(), 150)
  await s.updateTier(tier.id, { price: 100, limits: LIMITS }, ACTOR)
  assert.equal(await upcomingAmount(), 100, 'the stored price is back on the upcoming invoice')
  assert.equal(await s.pendingTierChangeFor(t), null)
})

test('D2: a change made while an upgrade is unpaid drops the upgrade; the credit is worked out from the paid plan; the next invoice uses it', async () => {
  const t = await newCompany('drop unpaid upgrade')
  const a = await customTier(t, 'TEST D2 A 100', 100)
  const b = await customTier(t, 'TEST D2 B 250', 250)
  const c = await customTier(t, 'TEST D2 C 60', 60)
  await s.assignPlan(t, a, ACTOR)
  await s.markPaid((await invoices(t)).find((i) => i.status === 'unpaid').id, { method: 'Cash' }, ACTOR)
  await s.assignPlan(t, b, ACTOR, { immediate: true })
  assert.equal((await adjustments(t)).find((i) => i.amount === 150).status, 'unpaid')
  await s.assignPlan(t, c, ACTOR, { immediate: true })
  assert.equal((await adjustments(t)).find((i) => i.amount === 150).status, 'cancelled', 'the unpaid upgrade adjustment is cancelled')
  const sub = await activeSub(t)
  assert.equal(sub.tierId, c)
  assert.equal(sub.credit, 40, 'credit is the 100 paid minus 60, not 250 minus 60')
  const upcoming = (await invoices(t)).filter((i) => i.status === 'upcoming')
  assert.equal(upcoming.length, 1, 'the new plan has one upcoming invoice')
  assert.ok(upcoming[0].items.includes('TEST D2 C 60'))
  await fastForwardUpcoming(t)
  const issued = (await invoices(t)).find((i) => i.items.includes('TEST D2 C 60') && !['upcoming', 'cancelled'].includes(i.status))
  assert.equal(issued.amount, 20, 'the 60 invoice is settled by 40 of credit')
  assert.ok(issued.items.includes('Credit from plan change'))
  assert.equal((await activeSub(t)).credit, 0, 'the credit is used up')
})

test('D3: replacing a scheduled plan change writes an audit line for the change it drops', async () => {
  const t = await newCompany('replace scheduled')
  const a = await customTier(t, 'TEST D3 A 100', 100)
  const b = await customTier(t, 'TEST D3 B 200', 200)
  const c = await customTier(t, 'TEST D3 C 150', 150)
  await s.assignPlan(t, a, ACTOR)
  await s.markPaid((await invoices(t)).find((i) => i.status === 'unpaid').id, { method: 'Cash' }, ACTOR)
  await s.assignPlan(t, b, ACTOR)
  await s.assignPlan(t, c, ACTOR)
  const { rows } = await query(
    `SELECT target_label, old_value FROM billing_audit_log WHERE target_type = 'company' AND target_id = $1 AND action = 'Scheduled plan change replaced'`, [t])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].old_value.tier, 'TEST D3 B 200', 'the audit line names the dropped change')
  assert.equal((await scheduledSub(t)).tierId, c)
})

test('D5: a scheduled plan change shows a banner on the Company Admin screen', async () => {
  const t = await newCompany('scheduled banner')
  const a = await customTier(t, 'TEST D5 A 100', 100)
  const b = await customTier(t, 'TEST D5 B 200', 200)
  await s.assignPlan(t, a, ACTOR)
  await s.markPaid((await invoices(t)).find((i) => i.status === 'unpaid').id, { method: 'Cash' }, ACTOR)
  await s.assignPlan(t, b, ACTOR)
  const view = await companyOverview(t)
  assert.ok(view.banners.some((x) => x.text.startsWith('Your plan changes to TEST D5 B 200 on ')), 'the scheduled change has a banner')
})

after(async () => {
  if (createdTenants.length) await query(`DELETE FROM tenants WHERE id = ANY($1::uuid[])`, [createdTenants])
  if (createdStandard.length) await query(`UPDATE billing_tiers SET status = 'inactive' WHERE id = ANY($1::uuid[])`, [createdStandard])
  await pool.end()
})
