// D29/D30: blocking items to fit a plan limit.
// - System block: after 48 hours over a limit, keep the oldest items (by created_at, then id) and block the rest.
// - Admin block: the Company Admin blocks an item on purpose. Unblocking is allowed only if the plan has room.
// - Upgrade (D38): system blocks are restored, oldest first, while the company still fits the plan.
// Blocked items keep their data. Branch blocks use branches.status, employee blocks use users.is_active
// (with staff.status kept in step), product blocks use products.status. plan_blocked_by says who blocked it.
import { query } from '../../../config/db.js'
import { activeLimits, usageFor, overKeys, overLimitState, resetOverLimitClock, OVER_LIMIT_HOURS } from './billing.usage.js'

export const ITEM_TYPES = ['branch', 'user', 'product', 'bundle']
const ITEM_LABEL = { branch: 'branch', user: 'employee', product: 'product', bundle: 'bundle' }
const COUNTED_ROLES = ['branch_manager', 'inventory_manager', 'cashier']
const ROLE_KEYS = {
  maxBranchManagers: ['branch_manager'],
  maxInventoryManagers: ['inventory_manager'],
  maxCashiers: ['cashier'],
  maxTotalEmployees: COUNTED_ROLES,
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const runner = (client) => (sql, params) => client.query(sql, params)

function planError(message, code, status) {
  const err = new Error(message)
  err.status = status
  err.code = code
  return err
}

// Items beyond the first `keep` in creation order. `sql` must select id and created_at.
async function itemsBeyond(client, sql, params, keep) {
  const { rows } = await client.query(`SELECT id FROM (${sql}) x ORDER BY created_at, id OFFSET $${params.length + 1}`, [
    ...params,
    Math.max(0, keep),
  ])
  return rows.map((r) => r.id)
}

// The plan limit for a key as a number, or null when unlimited.
function keepFor(plan, key) {
  const limit = plan.limits[key]
  if (limit?.unlimited) return null
  return Number(limit?.value ?? 0)
}

async function blockBranches(client, tenantId, ids, by) {
  if (!ids.length) return
  await client.query(
    `UPDATE branches SET status = 'blocked', plan_blocked_by = $3 WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
    [tenantId, ids, by],
  )
}

async function blockUsers(client, tenantId, ids, by) {
  if (!ids.length) return
  await client.query(
    `UPDATE users SET is_active = false, plan_blocked_by = $3 WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
    [tenantId, ids, by],
  )
  await client.query(
    `UPDATE staff SET status = 'inactive' WHERE tenant_id = $1 AND user_id = ANY($2::uuid[]) AND status = 'active'`,
    [tenantId, ids],
  )
}

// A variant's children follow its parent.
async function blockProducts(client, tenantId, ids, by) {
  if (!ids.length) return
  await client.query(
    `UPDATE products SET status = 'inactive', plan_blocked_by = $3
     WHERE tenant_id = $1 AND (id = ANY($2::uuid[]) OR parent_id = ANY($2::uuid[]))`,
    [tenantId, ids, by],
  )
}

async function restoreOne(client, tenantId, type, id, marker) {
  if (type === 'branch') {
    await client.query(
      `UPDATE branches SET status = 'open', plan_blocked_by = NULL WHERE tenant_id = $1 AND id = $2 AND plan_blocked_by = $3`,
      [tenantId, id, marker],
    )
  } else if (type === 'user') {
    await client.query(
      `UPDATE users SET is_active = true, plan_blocked_by = NULL WHERE tenant_id = $1 AND id = $2 AND plan_blocked_by = $3`,
      [tenantId, id, marker],
    )
    await client.query(
      `UPDATE staff SET status = 'active' WHERE tenant_id = $1 AND user_id = $2 AND status = 'inactive'`,
      [tenantId, id],
    )
  } else {
    await client.query(
      `UPDATE products SET status = 'active', plan_blocked_by = NULL
       WHERE tenant_id = $1 AND (id = $2 OR (parent_id = $2 AND plan_blocked_by = $3)) AND plan_blocked_by = $3`,
      [tenantId, id, marker],
    )
  }
}

// Over-limit keys that still hold after the change. Same rule as the 48-hour window.
async function overNow(client, tenantId) {
  const plan = await activeLimits(tenantId, runner(client))
  if (!plan) return []
  return overKeys(plan, await usageFor(tenantId, runner(client)))
}

// A plan goes live: it is in force from now. Blocks are lifted as far as the plan allows, and the 48-hour clock starts.
export async function goLive(client, tenantId, subId, at) {
  await client.query(
    `UPDATE billing_subscriptions SET live_at = $2, activation_invoice_id = NULL WHERE id = $1 AND live_at IS NULL`,
    [subId, at],
  )
  await liftSystemBlocks(client, tenantId)
  await resetOverLimitClock(client, tenantId, at)
}

// Paying a plan's activation invoice takes it live.
export async function goLiveForInvoice(client, invoiceId, at) {
  const { rows } = await client.query(
    `SELECT id, tenant_id AS "tenantId" FROM billing_subscriptions WHERE activation_invoice_id = $1 AND live_at IS NULL`,
    [invoiceId],
  )
  for (const s of rows) await goLive(client, s.tenantId, s.id, at)
}

// Called by the billing job. Only keys over the limit for 48 hours or more are enforced.
export async function enforceOverLimit(client, tenantId, now = new Date()) {
  const db = runner(client)
  const plan = await activeLimits(tenantId, db)
  if (!plan) return
  const state = await overLimitState(tenantId, db)
  const expired = new Set(
    state.keys.filter((k) => now - new Date(k.since) >= OVER_LIMIT_HOURS * 3600000).map((k) => k.key),
  )
  if (!expired.size) return
  const t = tenantId

  if (expired.has('maxBranches') && keepFor(plan, 'maxBranches') !== null) {
    const sql = `SELECT id, created_at FROM branches WHERE tenant_id = $1 AND status = 'open'`
    await blockBranches(client, t, await itemsBeyond(client, sql, [t], keepFor(plan, 'maxBranches')), 'system')
  }
  // Role limits first, then the combined employee limit on whoever is still active.
  for (const key of ['maxBranchManagers', 'maxInventoryManagers', 'maxCashiers', 'maxTotalEmployees']) {
    if (!expired.has(key) || keepFor(plan, key) === null) continue
    const sql = `SELECT u.id, u.created_at FROM users u
       JOIN roles r ON r.id = u.role_id LEFT JOIN branches b ON b.id = u.branch_id
       WHERE u.tenant_id = $1 AND u.is_active = true AND r.slug = ANY($2::text[])
         AND (u.branch_id IS NULL OR b.status = 'open')`
    await blockUsers(client, t, await itemsBeyond(client, sql, [t, ROLE_KEYS[key]], keepFor(plan, key)), 'system')
  }
  if (expired.has('maxProducts') && keepFor(plan, 'maxProducts') !== null) {
    const sql = `SELECT p.id, p.created_at FROM products p JOIN branches b ON b.id = p.branch_id
       WHERE p.tenant_id = $1 AND p.type <> 'bundle' AND p.parent_id IS NULL AND p.status = 'active' AND b.status = 'open'`
    await blockProducts(client, t, await itemsBeyond(client, sql, [t], keepFor(plan, 'maxProducts')), 'system')
  }
  if (expired.has('maxBundles') && keepFor(plan, 'maxBundles') !== null) {
    const sql = `SELECT p.id, p.created_at FROM products p JOIN branches b ON b.id = p.branch_id
       WHERE p.tenant_id = $1 AND p.type = 'bundle' AND p.status = 'active' AND b.status = 'open'`
    await blockProducts(client, t, await itemsBeyond(client, sql, [t], keepFor(plan, 'maxBundles')), 'system')
  }
}

// Upgrade (D38): restore system blocks, oldest first. Each one is kept only if the company still fits.
export async function liftSystemBlocks(client, tenantId) {
  const lists = [
    ['branch', `SELECT id, created_at FROM branches WHERE tenant_id = $1 AND plan_blocked_by = 'system'`],
    ['user', `SELECT id, created_at FROM users WHERE tenant_id = $1 AND plan_blocked_by = 'system'`],
    ['product', `SELECT id, created_at FROM products WHERE tenant_id = $1 AND plan_blocked_by = 'system'`],
  ]
  for (const [type, sql] of lists) {
    const { rows } = await client.query(`${sql} ORDER BY created_at, id`, [tenantId])
    for (const { id } of rows) {
      await client.query('SAVEPOINT plan_restore')
      await restoreOne(client, tenantId, type, id, 'system')
      if ((await overNow(client, tenantId)).length) await client.query('ROLLBACK TO SAVEPOINT plan_restore')
      await client.query('RELEASE SAVEPOINT plan_restore')
    }
  }
}

async function loadItem(client, tenantId, type, id) {
  if (type === 'branch') {
    const { rows } = await client.query(`SELECT plan_blocked_by AS marker FROM branches WHERE tenant_id = $1 AND id = $2`, [tenantId, id])
    return rows[0]
  }
  if (type === 'user') {
    const { rows } = await client.query(
      `SELECT u.plan_blocked_by AS marker FROM users u JOIN roles r ON r.id = u.role_id
       WHERE u.tenant_id = $1 AND u.id = $2 AND r.slug = ANY($3::text[])`,
      [tenantId, id, COUNTED_ROLES],
    )
    return rows[0]
  }
  const isBundle = type === 'bundle'
  const { rows } = await client.query(
    `SELECT plan_blocked_by AS marker FROM products
     WHERE tenant_id = $1 AND id = $2 AND parent_id IS NULL AND ((type = 'bundle') = $3)`,
    [tenantId, id, isBundle],
  )
  return rows[0]
}

// The Company Admin blocks or unblocks one item. Unblocking is refused when the plan has no room for it.
export async function setItemBlock(client, tenantId, { type, id, blocked }) {
  if (!ITEM_TYPES.includes(type)) throw planError('Unknown item type.', 'BAD_TYPE', 400)
  if (!UUID.test(String(id))) throw planError('That item was not found.', 'NOT_FOUND', 404)
  const item = await loadItem(client, tenantId, type, id)
  if (!item) throw planError('That item was not found.', 'NOT_FOUND', 404)

  if (blocked) {
    if (item.marker === 'admin') return
    if (type === 'branch') await blockBranches(client, tenantId, [id], 'admin')
    else if (type === 'user') await blockUsers(client, tenantId, [id], 'admin')
    else await blockProducts(client, tenantId, [id], 'admin')
    return
  }
  if (!item.marker) return
  await restoreOne(client, tenantId, type, id, item.marker)
  if ((await overNow(client, tenantId)).length) {
    throw planError(
      `Your plan has no room for this ${ITEM_LABEL[type]}. Block another ${ITEM_LABEL[type]} first.`,
      'PLAN_LIMIT',
      409,
    )
  }
}

export async function supportContact() {
  const { rows } = await query(`SELECT support_email AS email, support_phone AS phone FROM billing_settings WHERE id = 1`)
  return { email: rows[0]?.email || '', phone: rows[0]?.phone || '' }
}

// What a blocked employee sees on login or when a session is refused (D30).
export async function planPauseMessage() {
  const c = await supportContact()
  const contact = [c.email, c.phone].filter(Boolean).join(' or ')
  return `Your access is paused because your company is over its plan limit. ${
    contact ? `Contact support: ${contact}.` : 'Contact your company administrator.'
  }`
}

// Data for the Company Admin's choose-what-stays-active screen.
export async function planBlockSummary(tenantId) {
  const plan = await activeLimits(tenantId)
  const state = await overLimitState(tenantId)
  const usage = await usageFor(tenantId)
  const [branches, users, products, bundles] = await Promise.all([
    query(
      `SELECT id, name, status, plan_blocked_by AS "blockedBy" FROM branches
       WHERE tenant_id = $1 ORDER BY created_at, id LIMIT 300`,
      [tenantId],
    ),
    query(
      `SELECT u.id, u.full_name AS name, r.slug AS role, u.is_active AS active, u.plan_blocked_by AS "blockedBy"
       FROM users u JOIN roles r ON r.id = u.role_id
       WHERE u.tenant_id = $1 AND r.slug = ANY($2::text[]) ORDER BY u.created_at, u.id LIMIT 300`,
      [tenantId, COUNTED_ROLES],
    ),
    query(
      `SELECT id, name, status, plan_blocked_by AS "blockedBy" FROM products
       WHERE tenant_id = $1 AND type <> 'bundle' AND parent_id IS NULL ORDER BY created_at, id LIMIT 300`,
      [tenantId],
    ),
    query(
      `SELECT id, name, status, plan_blocked_by AS "blockedBy" FROM products
       WHERE tenant_id = $1 AND type = 'bundle' ORDER BY created_at, id LIMIT 300`,
      [tenantId],
    ),
  ])
  return {
    plan: plan ? { name: plan.plan, limits: plan.limits } : null,
    usage,
    over: state.keys,
    blocked: state.blocked,
    hoursLeft: state.hoursLeft,
    items: {
      branches: branches.rows,
      users: users.rows,
      products: products.rows,
      bundles: bundles.rows,
    },
    support: await supportContact(),
  }
}
