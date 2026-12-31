// D29/D30/D38 against the real database: 48-hour system block, admin unblock limit, upgrade restore.
// Run: node --test src/modules/super-admin/billing/billing.planblock.test.js
// Creates "TEST Plan Block ..." companies and removes them at the end.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { query, pool, withTransaction } from '../../../config/db.js'
import * as s from './billing.service.js'
import { overLimitState } from './billing.usage.js'
import { enforceOverLimit, liftSystemBlocks, setItemBlock } from './billing.planblock.js'

const ACTOR = 'Automated test'
const stamp = Date.now().toString(36)
const created = []
const LIMITS = Object.fromEntries(s.LIMIT_KEYS.map((k) => [k, 10]))

async function companyWithBranchLimit(maxBranches) {
  const slug = `test-planblock-${stamp}-${created.length}`
  const { rows } = await query(`INSERT INTO tenants (name, slug) VALUES ($1, $2) RETURNING id`, [`TEST Plan Block ${created.length}`, slug])
  const tenantId = rows[0].id
  created.push(tenantId)
  await s.createCustomTier(tenantId, { name: 'Block test', price: 100, billingCycle: 'monthly', limits: { ...LIMITS, maxBranches: { value: maxBranches } } }, ACTOR)
  const { rows: tier } = await query(`SELECT id FROM billing_tiers WHERE tenant_id = $1 AND name = 'Block test'`, [tenantId])
  await s.assignPlan(tenantId, tier[0].id, ACTOR, { immediate: true })
  const { rows: inv } = await query(`SELECT i.id FROM billing_invoices i JOIN billing_subscriptions b ON b.id = i.subscription_id WHERE b.tenant_id = $1 AND b.status = 'active' AND i.status = 'unpaid'`, [tenantId])
  for (const i of inv) await s.markPaid(i.id, { method: 'Cash' }, ACTOR)
  return tenantId
}

async function addBranches(tenantId, n) {
  const ids = []
  for (let i = 0; i < n; i++) {
    const { rows } = await query(`INSERT INTO branches (tenant_id, name) VALUES ($1, $2) RETURNING id`, [tenantId, `Branch ${i + 1}`])
    ids.push(rows[0].id)
  }
  return ids
}

// Put the company over its limit for 49 hours, as the billing job would see it.
async function overFor49Hours(tenantId) {
  await overLimitState(tenantId)
  await query(`UPDATE billing_over_limit SET first_seen_at = now() - interval '49 hours' WHERE tenant_id = $1`, [tenantId])
}

const statusOf = async (id) => (await query(`SELECT status, plan_blocked_by AS marker FROM branches WHERE id = $1`, [id])).rows[0]

after(async () => {
  if (created.length) await query(`DELETE FROM tenants WHERE id = ANY($1::uuid[])`, [created])
  await pool.end()
})

test('after 48 hours over the limit, the oldest branches stay open and the rest are blocked by the system', async () => {
  const tenantId = await companyWithBranchLimit(2)
  const [a, b, c] = await addBranches(tenantId, 3)
  await overFor49Hours(tenantId)
  await withTransaction((client) => enforceOverLimit(client, tenantId))
  assert.deepEqual(await statusOf(a), { status: 'open', marker: null })
  assert.deepEqual(await statusOf(b), { status: 'open', marker: null })
  assert.deepEqual(await statusOf(c), { status: 'blocked', marker: 'system' })
})

test('within 48 hours the system does not block anything', async () => {
  const tenantId = await companyWithBranchLimit(1)
  const [, second] = await addBranches(tenantId, 2)
  await overLimitState(tenantId)
  await withTransaction((client) => enforceOverLimit(client, tenantId))
  assert.equal((await statusOf(second)).marker, null)
})

test('admin cannot unblock a branch when the plan has no room for it', async () => {
  const tenantId = await companyWithBranchLimit(2)
  const [, , c] = await addBranches(tenantId, 3)
  await overFor49Hours(tenantId)
  await withTransaction((client) => enforceOverLimit(client, tenantId))
  await assert.rejects(
    withTransaction((client) => setItemBlock(client, tenantId, { type: 'branch', id: c, blocked: false })),
    (err) => err.code === 'PLAN_LIMIT' && err.status === 409,
  )
  assert.equal((await statusOf(c)).marker, 'system')
})

test('admin can unblock once another branch is blocked to make room', async () => {
  const tenantId = await companyWithBranchLimit(2)
  const [a, , c] = await addBranches(tenantId, 3)
  await overFor49Hours(tenantId)
  await withTransaction((client) => enforceOverLimit(client, tenantId))
  await withTransaction((client) => setItemBlock(client, tenantId, { type: 'branch', id: a, blocked: true }))
  await withTransaction((client) => setItemBlock(client, tenantId, { type: 'branch', id: c, blocked: false }))
  assert.deepEqual(await statusOf(a), { status: 'blocked', marker: 'admin' })
  assert.deepEqual(await statusOf(c), { status: 'open', marker: null })
})

test('an upgrade restores system blocks only as far as the new limit allows', async () => {
  const tenantId = await companyWithBranchLimit(2)
  const [, , c] = await addBranches(tenantId, 3)
  await overFor49Hours(tenantId)
  await withTransaction((client) => enforceOverLimit(client, tenantId))
  // Same limit: nothing comes back.
  await withTransaction((client) => liftSystemBlocks(client, tenantId))
  assert.equal((await statusOf(c)).marker, 'system')
  // Limit raised to 5 (an upgrade): the blocked branch comes back.
  await query(`UPDATE billing_subscriptions SET limits_snapshot = jsonb_set(limits_snapshot, '{maxBranches}', '{"value": 5}') WHERE tenant_id = $1 AND status = 'active'`, [tenantId])
  await withTransaction((client) => liftSystemBlocks(client, tenantId))
  assert.deepEqual(await statusOf(c), { status: 'open', marker: null })
})
