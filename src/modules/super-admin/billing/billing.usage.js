// Live usage and limit checks (spec 2, 8). Usage is counted from the records every time, never stored.
import { query } from '../../../config/db.js'
import { queueNotice, dispatchPending } from './billing.notify.js'

export const USAGE_LABELS = {
  maxBranches: 'branches',
  maxBranchManagers: 'branch managers',
  maxInventoryManagers: 'inventory managers',
  maxCashiers: 'cashiers',
  maxTotalEmployees: 'employees',
  maxProducts: 'products',
  maxBundles: 'bundles',
}
const ROLE_KEY = { branch_manager: 'maxBranchManagers', inventory_manager: 'maxInventoryManagers', cashier: 'maxCashiers' }

// One Branch Manager and one Inventory Manager per branch: their limits always follow the branch limit (Flow 9 rule).
export function withBranchRoleLimits(limits) {
  if (!limits || !limits.maxBranches) return limits
  return { ...limits, maxBranchManagers: { ...limits.maxBranches }, maxInventoryManagers: { ...limits.maxBranches } }
}

// The active plan's limits, or null when the company has no plan yet.
export async function activeLimits(tenantId, db = query) {
  // The plan in force is the latest one that has gone live (see billing_subscriptions.live_at).
  const { rows } = await db(
    `SELECT t.id AS "tierId", t.name AS "plan", COALESCE(s.limits_snapshot, t.limits) AS limits FROM billing_subscriptions s
     JOIN billing_tiers t ON t.id = s.tier_id WHERE s.tenant_id = $1 AND s.live_at IS NOT NULL
     ORDER BY s.live_at DESC LIMIT 1`,
    [tenantId],
  )
  return rows[0] ? { ...rows[0], limits: withBranchRoleLimits(rows[0].limits) } : null
}

// Counts per rule: active branches; active employees per role; products (a variant counts once: its
// children are not counted); bundles. Local Admin and Company Admin are not counted (D8).
// Shapes the counts for one company from its rows. usageFor and usageForMany both use it, so they always agree.
function shapeUsage({ branches = 0, byRole = {}, products = 0, bundles = 0 }) {
  const usage = {
    maxBranches: branches,
    maxBranchManagers: byRole.branch_manager || 0,
    maxInventoryManagers: byRole.inventory_manager || 0,
    maxCashiers: byRole.cashier || 0,
    maxProducts: products,
    maxBundles: bundles,
  }
  usage.maxTotalEmployees = usage.maxBranchManagers + usage.maxInventoryManagers + usage.maxCashiers
  return usage
}

// Usage for many companies in three set-based queries (the Super Admin plan list). Same counts as usageFor.
// Returns { [tenantId]: usage }.
export async function usageForMany(tenantIds, db = query) {
  const ids = [...new Set(tenantIds)]
  if (!ids.length) return {}
  const branches = await db(`SELECT tenant_id, count(*)::int AS n FROM branches WHERE tenant_id = ANY($1::uuid[]) AND status = 'open' GROUP BY tenant_id`, [ids])
  const roles = await db(
    `SELECT u.tenant_id, r.slug, count(*)::int AS n FROM users u JOIN roles r ON r.id = u.role_id
     LEFT JOIN branches b ON b.id = u.branch_id
     WHERE u.tenant_id = ANY($1::uuid[]) AND u.is_active = true AND r.slug IN ('branch_manager', 'inventory_manager', 'cashier')
       AND (u.branch_id IS NULL OR b.status = 'open')
     GROUP BY u.tenant_id, r.slug`,
    [ids],
  )
  const products = await db(
    `SELECT p.tenant_id, count(*) FILTER (WHERE p.type = 'bundle')::int AS bundles,
            count(*) FILTER (WHERE p.type <> 'bundle' AND p.parent_id IS NULL)::int AS products
     FROM products p
     WHERE p.tenant_id = ANY($1::uuid[]) AND p.status = 'active'
       AND (p.branch_id IS NULL OR p.branch_id IN (SELECT b.id FROM branches b WHERE b.tenant_id = p.tenant_id AND b.status = 'open'))
     GROUP BY p.tenant_id`,
    [ids],
  )
  const branchOf = Object.fromEntries(branches.rows.map((r) => [r.tenant_id, r.n]))
  const rolesOf = {}
  for (const r of roles.rows) (rolesOf[r.tenant_id] ||= {})[r.slug] = r.n
  const productsOf = Object.fromEntries(products.rows.map((r) => [r.tenant_id, r]))
  return Object.fromEntries(ids.map((id) => [id, shapeUsage({
    branches: branchOf[id] || 0,
    byRole: rolesOf[id] || {},
    products: productsOf[id]?.products || 0,
    bundles: productsOf[id]?.bundles || 0,
  })]))
}

export async function usageFor(tenantId, db = query) {
  // Run one query at a time: a transaction client cannot run queries in parallel.
  const branches = await db(`SELECT count(*)::int AS n FROM branches WHERE tenant_id = $1 AND status = 'open'`, [tenantId])
  const roles = await db(
    `SELECT r.slug, count(*)::int AS n FROM users u JOIN roles r ON r.id = u.role_id
     LEFT JOIN branches b ON b.id = u.branch_id
     WHERE u.tenant_id = $1 AND u.is_active = true AND r.slug IN ('branch_manager', 'inventory_manager', 'cashier')
       AND (u.branch_id IS NULL OR b.status = 'open')
     GROUP BY r.slug`,
    [tenantId],
  )
  const products = await db(
    `SELECT count(*) FILTER (WHERE type = 'bundle')::int AS bundles,
            count(*) FILTER (WHERE type <> 'bundle' AND parent_id IS NULL)::int AS products
     FROM products WHERE tenant_id = $1 AND status = 'active'
       AND (branch_id IS NULL OR branch_id IN (SELECT id FROM branches WHERE tenant_id = $1 AND status = 'open'))`,
    [tenantId],
  )
  return shapeUsage({
    branches: branches.rows[0].n,
    byRole: Object.fromEntries(roles.rows.map((r) => [r.slug, r.n])),
    products: products.rows[0].products,
    bundles: products.rows[0].bundles,
  })
}

export function limitView(stored) {
  if (!stored) return null
  return stored.unlimited ? { unlimited: true } : { value: stored.value }
}

const ROLE_LIMIT = { branch_manager: 'maxBranchManagers', inventory_manager: 'maxInventoryManagers', cashier: 'maxCashiers' }

// Staff by role. Roles without a limit (delivery, production, website) are not counted.
export async function assertRoleWithinLimit(tenantId, role, delta = 1, db = query) {
  const key = ROLE_LIMIT[role]
  if (key) await assertWithinLimit(tenantId, key, delta, db)
}

// Throws 403 PLAN_LIMIT when adding `delta` would go over the limit for `key`.
// No plan yet: nothing is enforced (see the report: companies without a plan).
export async function assertWithinLimit(tenantId, key, delta = 1, db = query) {
  const plan = await activeLimits(tenantId, db)
  if (!plan) return
  await assertNotOverLimitBlocked(tenantId, db)
  const checks = [key]
  if (key in ROLE_KEY) checks.push('maxTotalEmployees')
  const usage = await usageFor(tenantId, db)
  for (const k of checks) {
    const limit = plan.limits[k]
    if (!limit) {
      if (k !== 'maxTotalEmployees') throw planError(k, 0, usage[k] ?? 0, plan.plan)
      continue
    }
    if (limit.unlimited) continue
    const max = Number(limit.value)
    const used = usage[k] ?? 0
    if (used + delta > max) throw planError(k, max, used, plan.plan)
    // Warnings at 80% and 100% (D19), once per limit per day. Queued here and sent after commit.
    if (max > 0 && (used + delta) / max >= 0.8) {
      const level = used + delta >= max ? 100 : 80
      const today = new Date().toISOString().slice(0, 10)
      await db(
        `INSERT INTO billing_notifications (tenant_id, template, vars, dedupe_key)
         VALUES ($1, 'usage_warning', $2::jsonb, $3) ON CONFLICT (dedupe_key) DO NOTHING`,
        [tenantId, JSON.stringify({ used: used + delta, limit: max, percent: level, item: USAGE_LABELS[k], plan: plan.plan }), `usage:${tenantId}:${k}:${level}:${today}`],
      )
      await dispatchPending()
    }
  }
}

function planError(key, max, used, plan) {
  const label = USAGE_LABELS[key]
  const err = new Error(
    max === 0
      ? `Your plan (${plan}) does not include ${label}. Contact support to upgrade.`
      : `Your plan allows ${max} ${label}. Contact support to upgrade.`,
  )
  err.status = 403
  err.code = 'PLAN_LIMIT'
  err.limitKey = key
  return err
}

export { queueNotice }

// Spec 8 (48-hour rule). A key over its limit is recorded with the time it was first seen. Once that
// is 48 hours old, the company cannot add new items until it is back within limits. Editing and
// removing items stay allowed so the company can fix it.
export const OVER_LIMIT_HOURS = 48

export async function overLimitState(tenantId, db = query) {
  const plan = await activeLimits(tenantId, db)
  if (!plan) {
    await db('DELETE FROM billing_over_limit WHERE tenant_id = $1', [tenantId])
    return { keys: [], blocked: false, hoursLeft: null }
  }
  const usage = await usageFor(tenantId, db)
  const over = overKeys(plan, usage)
  if (over.length) {
    const { rows: added } = await db(
      `INSERT INTO billing_over_limit (tenant_id, limit_key)
       SELECT $1, k FROM unnest($2::text[]) AS k ON CONFLICT DO NOTHING RETURNING limit_key AS key`,
      [tenantId, over],
    )
    for (const r of added) await queueOverLimitStarted({ query: db }, tenantId, r.key, new Date(), plan.plan)
  }
  await db(
    `DELETE FROM billing_over_limit WHERE tenant_id = $1 AND NOT (limit_key = ANY($2::text[]))`,
    [tenantId, over],
  )
  const { rows } = await db(
    `SELECT limit_key AS key, first_seen_at AS "since" FROM billing_over_limit WHERE tenant_id = $1 ORDER BY first_seen_at`,
    [tenantId],
  )
  const oldest = rows[0]?.since ? new Date(rows[0].since) : null
  const hoursOver = oldest ? (Date.now() - oldest.getTime()) / 3600000 : 0
  return {
    keys: rows.map((r) => ({ key: r.key, label: USAGE_LABELS[r.key], since: r.since })),
    blocked: hoursOver >= OVER_LIMIT_HOURS,
    hoursLeft: oldest ? Math.max(0, Math.ceil(OVER_LIMIT_HOURS - hoursOver)) : null,
  }
}

// Keys whose usage is above the plan limit. Unlimited and missing limits never count.
export function overKeys(plan, usage) {
  return Object.entries(plan.limits)
    .filter(([k, l]) => l && !l.unlimited && (usage[k] ?? 0) > Number(l.value))
    .map(([k]) => k)
}

// The grace-period email (spec 8). It tells the Company Admin the deadline, after which the system blocks the excess.
async function queueOverLimitStarted(tx, tenantId, key, since, planName) {
  const blockAt = new Date(since.getTime() + OVER_LIMIT_HOURS * 3600000)
  await queueNotice(tx, {
    tenantId, key: `overlimit-start:${tenantId}:${key}:${since.toISOString()}`, template: 'over_limit_started',
    vars: { item: USAGE_LABELS[key], plan: planName, hours: OVER_LIMIT_HOURS, blockAt: `${blockAt.toISOString().replace('T', ' ').slice(0, 16)} UTC` },
  })
}

// D28: the 48-hour window starts at the effective moment of a plan change, so each change restarts it.
export async function resetOverLimitClock(client, tenantId, at) {
  const db = (sql, params) => client.query(sql, params)
  const plan = await activeLimits(tenantId, db)
  const over = plan ? overKeys(plan, await usageFor(tenantId, db)) : []
  await db(`DELETE FROM billing_over_limit WHERE tenant_id = $1 AND NOT (limit_key = ANY($2::text[]))`, [tenantId, over])
  if (over.length) {
    await db(
      `INSERT INTO billing_over_limit (tenant_id, limit_key, first_seen_at)
       SELECT $1, k, $3::timestamptz FROM unnest($2::text[]) AS k
       ON CONFLICT (tenant_id, limit_key) DO UPDATE SET first_seen_at = EXCLUDED.first_seen_at`,
      [tenantId, over, at],
    )
    for (const key of over) await queueOverLimitStarted(client, tenantId, key, new Date(at), plan.plan)
  }
}

export async function assertNotOverLimitBlocked(tenantId, db = query) {
  const state = await overLimitState(tenantId, db)
  if (state.blocked) {
    const err = new Error('Your company is over its plan limit for more than 48 hours, so new items cannot be added. Remove items to get back within the limit, or contact support.')
    err.status = 403
    err.code = 'PLAN_OVER_LIMIT_BLOCKED'
    throw err
  }
  return state
}
