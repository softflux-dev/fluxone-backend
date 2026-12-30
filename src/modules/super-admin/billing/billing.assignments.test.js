// Assignments list (Super Admin plan column) and Flow 7 delete rules, against the real database.
// Run: node --test src/modules/super-admin/billing/billing.assignments.test.js
// Creates test companies named "TEST Assignments ..." and removes them at the end.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { query, pool } from '../../../config/db.js'
import * as s from './billing.service.js'
import { usageFor, usageForMany } from './billing.usage.js'

const stamp = Date.now().toString(36)
const ACTOR = 'Automated test'
const LIMITS = Object.fromEntries(s.LIMIT_KEYS.map((k) => [k, 10]))
const created = []

async function newCompany(label) {
  const { rows } = await query(`INSERT INTO tenants (name, slug) VALUES ($1, $2) RETURNING id`, [`TEST Assignments ${label}`, `test-assign-${stamp}-${created.length}`])
  created.push(rows[0].id)
  return rows[0].id
}

test('usageForMany gives the same counts as usageFor for each company', async () => {
  const a = await newCompany('usage A')
  const b = await newCompany('usage B')
  const many = await usageForMany([a, b])
  assert.deepEqual(many[a], await usageFor(a))
  assert.deepEqual(many[b], await usageFor(b))
})

test('listAssignments: usage and pending change match the per-company functions', async () => {
  const id = await newCompany('list')
  const tier = await s.createCustomTier(id, { name: 'List custom', price: 1000, billingCycle: 'monthly', limits: LIMITS }, ACTOR)
  await s.assignPlan(id, tier.id, ACTOR)
  // A higher limit is a pending change: it waits for the next billing date.
  await s.updateTier(tier.id, { limits: { ...LIMITS, maxProducts: 20 } }, ACTOR)
  const list = await s.listAssignments()
  const mine = list[id]
  assert.ok(mine, 'company appears in the list')
  assert.equal(mine.tierId, tier.id)
  assert.deepEqual(mine.usage, await usageFor(id))
  const single = await s.pendingTierChangeFor(id)
  assert.ok(mine.pendingTierChange, 'the pending change is listed')
  assert.equal(mine.pendingTierChange.effectiveOn, single.effectiveOn)
  assert.equal(mine.pendingTierChange.good, single.good)
})

test('Flow 7: a custom tier cannot be deleted from the tier list rules', async () => {
  const id = await newCompany('delete custom')
  const tier = await s.createCustomTier(id, { name: 'Delete custom', price: 500, billingCycle: 'monthly', limits: LIMITS }, ACTOR)
  await assert.rejects(() => s.deleteTier(tier.id, ACTOR), (err) => err.status === 409)
})

after(async () => {
  if (created.length) await query(`DELETE FROM tenants WHERE id = ANY($1::uuid[])`, [created])
  await pool.end()
})

test('invoice lookup: display id works, and a bad id is a 404, not a 500', async () => {
  const id = await newCompany('invoice lookup')
  const tier = await s.createCustomTier(id, { name: 'Lookup custom', price: 700, billingCycle: 'monthly', limits: LIMITS }, ACTOR)
  await s.assignPlan(id, tier.id, ACTOR)
  const { rows: [inv] } = await query(`SELECT id, display_id FROM billing_invoices WHERE tenant_id = $1 AND display_id IS NOT NULL LIMIT 1`, [id])
  assert.ok(inv, 'an invoice exists for the company')
  const byDisplay = await s.getInvoice(inv.display_id)
  const byUuid = await s.getInvoice(inv.id)
  assert.equal(byDisplay.id, inv.id)
  assert.equal(byUuid.id, inv.id)
  assert.ok(Array.isArray(byDisplay.emails) && Array.isArray(byDisplay.history))
  await assert.rejects(() => s.getInvoice('TEM-BIL-99999'), (err) => err.status === 404)
  await assert.rejects(() => s.getInvoice('not-a-uuid-or-id'), (err) => err.status === 404)
})
