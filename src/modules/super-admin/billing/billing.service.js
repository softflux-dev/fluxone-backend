// Subscriptions and billing invoices (spec v1.0). Rules come from FluxOne-Desktop/docs/decisions/rules.md.
import { query, withTransaction } from '../../../config/db.js'
import { queueNotice, dispatchPending } from './billing.notify.js'
import { parseLicensePdf, storeLicenseFile, licenseFileMeta, licenseFileContent } from './billing.files.js'
import { applyCredit, changeAmounts } from './billing.pricing.js'
import { resetOverLimitClock, OVER_LIMIT_HOURS, usageFor, overKeys, USAGE_LABELS, withBranchRoleLimits } from './billing.usage.js'
import { enforceOverLimit, goLive, goLiveForInvoice, liftSystemBlocks } from './billing.planblock.js'

export const LIMIT_KEYS = [
  'maxBranches', 'maxBranchManagers', 'maxInventoryManagers', 'maxCashiers', 'maxTotalEmployees', 'maxProducts', 'maxBundles',
]
const ROLE_LIMIT_KEYS = ['maxBranchManagers', 'maxInventoryManagers', 'maxCashiers']
// Each branch has one Branch Manager and one Inventory Manager, so these follow the branch limit (not typed in).
const DERIVED_LIMIT_KEYS = ['maxBranchManagers', 'maxInventoryManagers']
const CYCLE_MONTHS = { monthly: 1, quarterly: 3, yearly: 12 }
const PAYMENT_METHODS = ['Cash', 'Bank Transfer', 'Other']
const TERM_DEFAULT = 7

export const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra })

const isoDate = (d) => new Date(d).toISOString().slice(0, 10)

// YYYY-MM-DD plus one billing cycle, in UTC. The last day of a period is the day before this.
export function addCycle(dateStr, cycle) {
  const d = new Date(`${dateStr}T00:00:00Z`)
  d.setUTCMonth(d.getUTCMonth() + CYCLE_MONTHS[cycle])
  return isoDate(d)
}
function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return isoDate(d)
}
const dayBefore = (dateStr) => addDays(dateStr, -1)

// Whole days from a to b (YYYY-MM-DD, UTC).
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000)

// ---- Limits and prices ------------------------------------------------------------------

// Input: { maxBranches: 3 | 'unlimited' | {unlimited:true} | {value:3}, ... }
// Stored: { maxBranches: {value: 3} | {unlimited: true} }. A missing Max Total Employees means no cap.
export function normalizeLimits(input = {}) {
  const out = {}
  for (const key of LIMIT_KEYS) {
    if (DERIVED_LIMIT_KEYS.includes(key)) continue
    const raw = input[key]
    if (raw === undefined || raw === null || raw === '') {
      if (key === 'maxTotalEmployees') { out[key] = { unlimited: true }; continue }
      throw httpError(422, `Set a limit for ${key}. Use 0 for not included, or Unlimited.`)
    }
    if (raw === 'unlimited' || raw?.unlimited === true) { out[key] = { unlimited: true }; continue }
    const n = typeof raw === 'object' ? Number(raw.value) : Number(raw)
    if (!Number.isInteger(n) || n < 0) throw httpError(422, `${key} must be a whole number from 0, or Unlimited.`)
    out[key] = { value: n }
  }
  Object.assign(out, withBranchRoleLimits(out))
  const total = out.maxTotalEmployees
  if (!total.unlimited) {
    for (const key of ROLE_LIMIT_KEYS) {
      if (!out[key].unlimited && out[key].value > total.value) {
        throw httpError(422, 'Max Total Employees cannot be smaller than a single role limit.')
      }
    }
  }
  return out
}

export function normalizePrice(price, cycle) {
  const p = Number(price)
  if (!Number.isFinite(p) || p < 0) throw httpError(422, 'Enter a price of 0 or more.')
  if (p === 0) return { price: 0, billingCycle: null }
  if (!CYCLE_MONTHS[cycle]) throw httpError(422, 'Choose Monthly, Quarterly or Yearly for a paid tier.')
  return { price: p, billingCycle: cycle }
}

// ---- Tiers ------------------------------------------------------------------------------

const TIER_SELECT = `
  SELECT
    t.id, t.name, t.kind, t.tenant_id AS "tenantId", t.description,
    t.price::float8 AS price, t.billing_cycle AS "billingCycle", t.limits, t.status,
    t.is_default AS "isDefault", t.white_label AS "whiteLabel",
    t.license_issue_date::text AS "licenseIssueDate", t.delivery_type AS "deliveryType",
    tn.name AS "companyName", tn.display_id AS "companyRef",
    (SELECT count(*)::int FROM billing_subscriptions s WHERE s.tier_id = t.id AND s.status IN ('active', 'scheduled')) AS "companiesNow",
    (SELECT count(*)::int FROM billing_subscriptions s WHERE s.tier_id = t.id) AS "companiesEver",
    t.created_at AS "createdAt", t.updated_at AS "updatedAt"
  FROM billing_tiers t
  LEFT JOIN tenants tn ON tn.id = t.tenant_id
`

export async function listTiers({ kind = 'standard', status, q } = {}) {
  const { rows } = await query(
    `${TIER_SELECT}
     WHERE t.kind = $1
       AND ($2::text IS NULL OR t.status = $2)
       AND ($3::text IS NULL OR t.name ILIKE '%' || $3 || '%' OR COALESCE(tn.name, '') ILIKE '%' || $3 || '%')
     ORDER BY t.is_default DESC, t.price ASC, t.name ASC`,
    [kind === 'custom' ? 'custom' : kind === 'enterprise' ? 'enterprise' : 'standard', status || null, q?.trim() || null],
  )
  return rows
}

async function loadTier(client, id) {
  const { rows } = await client.query(`${TIER_SELECT} WHERE t.id = $1`, [id])
  return rows[0] || null
}

async function ensureUniqueStandardName(client, name, exceptId = null) {
  const { rows } = await client.query(
    `SELECT 1 FROM billing_tiers WHERE kind = 'standard' AND lower(name) = lower($1) AND ($2::uuid IS NULL OR id <> $2) LIMIT 1`,
    [name, exceptId],
  )
  if (rows.length) throw httpError(409, 'A tier with this name already exists.')
}

function tierSnapshot(tier) {
  if (!tier) return null
  return {
    name: tier.name, kind: tier.kind, price: tier.price, billingCycle: tier.billingCycle,
    limits: withBranchRoleLimits(tier.limits), status: tier.status, isDefault: tier.isDefault,
  }
}

export async function createTier(input, actor) {
  const name = String(input.name || '').trim()
  if (!name) throw httpError(422, 'Enter a tier name.')
  const { price, billingCycle } = normalizePrice(input.price, input.billingCycle)
  const limits = normalizeLimits(input.limits)
  return withTransaction(async (client) => {
    await ensureUniqueStandardName(client, name)
    const { rows: def } = await client.query(`SELECT 1 FROM billing_tiers WHERE is_default LIMIT 1`)
    // A default tier must always exist: when there is none, the new tier is made the default and must be Active.
    const makeDefault = def.length === 0
    const status = makeDefault || input.status !== 'inactive' ? 'active' : 'inactive'
    const { rows } = await client.query(
      `INSERT INTO billing_tiers (name, kind, description, price, billing_cycle, limits, status, is_default)
       VALUES ($1, 'standard', $2, $3, $4, $5, $6, $7) RETURNING id`,
      [name, String(input.description || '').trim(), price, billingCycle, limits, status, makeDefault],
    )
    const tier = await loadTier(client, rows[0].id)
    await audit(client, actor, 'Tier created', 'tier', tier.id, tier.name, null, tierSnapshot(tier))
    return tier
  })
}

// Flow 6: a tier edit is saved at once for new assignments, but each company on the tier keeps its terms
// until its next billing cycle (see applyTierEdit).
async function updateTierTx(id, input, actor) {
  return withTransaction(async (client) => {
    const old = await loadTier(client, id)
    if (!old) throw httpError(404, 'Tier not found.')
    if (old.kind === 'enterprise') throw httpError(409, 'An enterprise license is changed from its license record, not as a tier.')
    const name = input.name === undefined ? old.name : String(input.name).trim()
    if (!name) throw httpError(422, 'Enter a tier name.')
    if (old.kind === 'standard') await ensureUniqueStandardName(client, name, id)
    const priced = normalizePrice(input.price ?? old.price, input.billingCycle ?? old.billingCycle)
    const limits = input.limits ? normalizeLimits(input.limits) : old.limits
    await client.query(
      `UPDATE billing_tiers SET name = $2, description = COALESCE($3, description), price = $4, billing_cycle = $5,
         limits = $6, updated_at = now() WHERE id = $1`,
      [id, name, input.description === undefined ? null : String(input.description).trim(), priced.price, priced.billingCycle, limits],
    )
    const tier = await loadTier(client, id)
    await audit(client, actor, 'Tier edited', 'tier', id, tier.name, tierSnapshot(old), tierSnapshot(tier))
    await applyTierEdit(client, tier, actor)
    return tier
  })
}

// ---- Tier edits (Flow 6) ----------------------------------------------------------------

const LIMIT_TEXT = (l) => (l?.unlimited ? Infinity : Number(l?.value ?? 0))
const LIMIT_SHOW = (l) => (l?.unlimited ? 'Unlimited' : String(Number(l?.value ?? 0)))

// What changes between two sets of terms (price, billing cycle, limits). Used for the audit label, the
// notice and the Company Admin banner. `kind` is upgrade, downgrade, mixed or price.
export function describeTermsChange(oldT, newT) {
  const lines = []
  let up = false
  let down = false
  for (const key of LIMIT_KEYS) {
    const a = oldT.limits?.[key]
    const b = newT.limits?.[key]
    const av = LIMIT_TEXT(a)
    const bv = LIMIT_TEXT(b)
    if (av === bv) continue
    if (bv > av) up = true
    else down = true
    lines.push(`${USAGE_LABELS[key]}: ${LIMIT_SHOW(a)} to ${LIMIT_SHOW(b)}.`)
  }
  const priceChanged = Number(oldT.price) !== Number(newT.price) || (oldT.billingCycle || null) !== (newT.billingCycle || null)
  if (priceChanged) lines.push(`Price: PKR ${Number(oldT.price)} to PKR ${Number(newT.price)}${newT.billingCycle ? ` ${newT.billingCycle}` : ''}.`)
  const limitsChanged = up || down
  const label = limitsChanged && priceChanged ? 'Tier limits and price changed'
    : limitsChanged ? (up && !down ? 'Tier limits upgraded' : down && !up ? 'Tier limits downgraded' : 'Tier limits changed')
      : priceChanged ? 'Tier price changed' : null
  const kind = limitsChanged ? (up && !down ? 'upgrade' : down && !up ? 'downgrade' : 'mixed') : priceChanged ? 'price' : null
  // good = the company gains: more limits, or a lower price with the same limits (Flow 6.6). Shows the congratulations banner.
  const good = kind === 'upgrade' || (kind === 'price' && Number(newT.price) < Number(oldT.price))
  return { changed: Boolean(label), label, kind, good, lines: lines.join(' '), priceChanged, limitsUp: up, limitsDown: down }
}

// The date a company's pending tier edit takes effect: its next billing date. A free plan has no invoice
// cycle, so it takes the next monthly date after its start (or the new cycle once it becomes paid).
async function effectiveDateFor(client, sub, tier) {
  const next = await nextBillingDate(client, sub)
  if (next) return next
  const cycle = tier.price > 0 && tier.billingCycle ? tier.billingCycle : 'monthly'
  const today = isoDate(new Date())
  let d = isoDate(sub.startsAt)
  while (d <= today) d = addCycle(d, cycle)
  return d
}

// Every active company on the tier takes the new terms at its own next billing cycle. Its upcoming invoice
// shows the new price now. Invoices already issued never change. A notice and a plan history entry are written.
async function applyTierEdit(client, tier, actor) {
  const { rows: subs } = await client.query(
    `SELECT s.id, s.tenant_id AS "tenantId", s.starts_at AS "startsAt", s.price_snapshot::float8 AS price,
            s.billing_cycle_snapshot AS "billingCycle", s.limits_snapshot AS limits, s.terms_effective_on::text AS "effectiveOn"
     FROM billing_subscriptions s WHERE s.tier_id = $1 AND s.status = 'active'`,
    [tier.id],
  )
  for (const sub of subs) {
    const change = describeTermsChange(
      { price: sub.price, billingCycle: sub.billingCycle, limits: sub.limits },
      { price: tier.price, billingCycle: tier.billingCycle, limits: tier.limits },
    )
    if (!change.changed) {
      // The edit was reverted to what the company already has: nothing is pending.
      await client.query(`UPDATE billing_subscriptions SET terms_effective_on = NULL WHERE id = $1`, [sub.id])
      // D1: an upcoming invoice may still carry the price from the first edit. Put the stored price back.
      const { rows: reverted } = await client.query(
        `SELECT id, period_start::text AS "periodStart", period_end::text AS "periodEnd" FROM billing_invoices
         WHERE subscription_id = $1 AND status = 'upcoming' AND price <> $2`,
        [sub.id, sub.price],
      )
      for (const inv of reverted) {
        await client.query(
          `UPDATE billing_invoices SET price = $2, plan_name = $3, items = $4::jsonb WHERE id = $1`,
          [inv.id, sub.price, tier.name, JSON.stringify([{ description: `${tier.name} (${inv.periodStart} to ${inv.periodEnd})`, amount: sub.price }])],
        )
      }
      continue
    }
    const effective = sub.effectiveOn || (await effectiveDateFor(client, sub, tier))
    if (change.priceChanged) {
      const { rows: upcoming } = await client.query(
        `SELECT id, period_start::text AS "periodStart", period_end::text AS "periodEnd" FROM billing_invoices
         WHERE subscription_id = $1 AND status = 'upcoming'`,
        [sub.id],
      )
      if (upcoming.length) {
        for (const inv of upcoming) {
          await client.query(
            `UPDATE billing_invoices SET price = $2, plan_name = $3, items = $4::jsonb WHERE id = $1`,
            [inv.id, tier.price, tier.name, JSON.stringify([{ description: `${tier.name} (${inv.periodStart} to ${inv.periodEnd})`, amount: tier.price }])],
          )
        }
      } else if (tier.price > 0 && tier.billingCycle) {
        // A free company that now pays: its first paid invoice is created for the effective date.
        await createUpcoming(client, { id: sub.id, tenantId: sub.tenantId }, tier, effective)
      }
    }
    await client.query(`UPDATE billing_subscriptions SET terms_effective_on = $2 WHERE id = $1`, [sub.id, effective])
    const over = overKeys({ limits: tier.limits }, await usageFor(sub.tenantId, (sql, params) => client.query(sql, params)))
    const overNote = change.limitsDown && over.length
      ? `Your company is above the new limit for ${over.map((k) => USAGE_LABELS[k]).join(', ')}. From ${effective} you have 48 hours to bring usage within the limit by choosing which branches, employees and desktop app users stay active. After that the excess is blocked automatically. Nothing is deleted.`
      : ''
    const company = await loadCompany(client, sub.tenantId)
    await queueNotice(client, {
      tenantId: sub.tenantId, key: `tier-edit:${sub.id}:${new Date().toISOString()}`, template: 'tier_changed',
      vars: { plan: tier.name, effectiveOn: effective, kind: change.kind, good: change.good, lines: change.lines, overNote },
    })
    await audit(client, actor, change.label, 'company', sub.tenantId, company.name,
      { price: sub.price, billingCycle: sub.billingCycle, limits: sub.limits },
      { tier: tier.name, price: tier.price, billingCycle: tier.billingCycle, limits: tier.limits, effectiveOn: effective })
  }
}

// The change a company has waiting for its next billing cycle, or null. Used for the Company Admin banner and the Super Admin views.
export async function pendingTierChangeFor(tenantId) {
  return (await pendingTierChangesFor([tenantId]))[tenantId] || null
}

// The same for many companies in one query. Returns { [tenantId]: change } for companies with a change waiting.
export async function pendingTierChangesFor(tenantIds) {
  const ids = [...new Set(tenantIds)]
  if (!ids.length) return {}
  const { rows } = await query(
    `SELECT s.tenant_id AS "tenantId", t.name AS plan, t.price::float8 AS "newPrice", t.billing_cycle AS "newCycle", t.limits AS "newLimits",
            s.price_snapshot::float8 AS price, s.billing_cycle_snapshot AS "billingCycle", s.limits_snapshot AS limits,
            s.terms_effective_on::text AS "effectiveOn"
     FROM billing_subscriptions s JOIN billing_tiers t ON t.id = s.tier_id
     WHERE s.tenant_id = ANY($1::uuid[]) AND s.status = 'active' AND s.terms_effective_on IS NOT NULL`,
    [ids],
  )
  const out = {}
  for (const r of rows) {
    const change = describeTermsChange(
      { price: r.price, billingCycle: r.billingCycle, limits: r.limits },
      { price: r.newPrice, billingCycle: r.newCycle, limits: r.newLimits },
    )
    if (change.changed) out[r.tenantId] = { plan: r.plan, effectiveOn: r.effectiveOn, ...change }
  }
  return out
}

export async function setTierStatus(id, active, actor) {
  return withTransaction(async (client) => {
    // Same lock as assigning a plan, so a company cannot move onto the tier while it is being deactivated.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('billing:tier:' || $1))`, [id])
    const tier = await loadTier(client, id)
    if (!tier) throw httpError(404, 'Tier not found.')
    if (tier.kind !== 'standard') throw httpError(409, 'Custom and enterprise tiers are not activated or deactivated.')
    if (tier.status === (active ? 'active' : 'inactive')) return tier
    if (!active) {
      // Rule A1: a company counts as on the tier if its current or scheduled subscription is on it.
      if (tier.isDefault) throw httpError(409, 'This is the default tier. Make another tier the default first.')
      if (tier.companiesNow > 0) {
        throw httpError(409, `This tier is used by ${tier.companiesNow} compan${tier.companiesNow === 1 ? 'y' : 'ies'} and cannot be deactivated. Move these companies to another plan first.`)
      }
    }
    await client.query(`UPDATE billing_tiers SET status = $2, updated_at = now() WHERE id = $1`, [id, active ? 'active' : 'inactive'])
    const next = await loadTier(client, id)
    await audit(client, actor, active ? 'Tier activated' : 'Tier deactivated', 'tier', id, tier.name, { status: tier.status }, { status: next.status })
    return next
  })
}

export async function setDefaultTier(id, actor) {
  return withTransaction(async (client) => {
    const tier = await loadTier(client, id)
    if (!tier) throw httpError(404, 'Tier not found.')
    if (tier.kind !== 'standard' || tier.status !== 'active') throw httpError(409, 'Only an active standard tier can be the default.')
    if (tier.isDefault) return tier
    await client.query(`UPDATE billing_tiers SET is_default = false WHERE is_default`)
    await client.query(`UPDATE billing_tiers SET is_default = true, updated_at = now() WHERE id = $1`, [id])
    await audit(client, actor, 'Default tier changed', 'tier', id, tier.name, { isDefault: false }, { isDefault: true })
    return loadTier(client, id)
  })
}

export async function deleteTier(id, actor) {
  return withTransaction(async (client) => {
    // Lock first, then read: an assignment to this tier cannot start between the checks below and the delete.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('billing:tier:' || $1))`, [id])
    const tier = await loadTier(client, id)
    if (!tier) throw httpError(404, 'Tier not found.')
    // Only standard tiers are deleted from the Subscriptions screen. Custom and enterprise tiers belong to one company.
    if (tier.kind !== 'standard') throw httpError(409, 'Only a standard tier can be deleted. Custom and enterprise tiers belong to one company.')
    // Rule A5: a tier that any company has used (current, ended or scheduled subscription) cannot be deleted.
    if (tier.companiesEver > 0) throw httpError(409, 'This tier has been used by companies and cannot be deleted.')
    if (tier.isDefault) throw httpError(409, 'This is the default tier. Make another tier the default first.')
    await client.query(`DELETE FROM billing_tiers WHERE id = $1`, [id])
    await audit(client, actor, 'Tier deleted', 'tier', id, tier.name, tierSnapshot(tier), null)
    return { deleted: true }
  })
}

// ---- Companies, plans and subscriptions -------------------------------------------------

async function loadCompany(client, tenantId) {
  const { rows } = await client.query(`SELECT id, name, display_id AS "ref" FROM tenants WHERE id = $1`, [tenantId])
  if (!rows[0]) throw httpError(404, 'Company not found.')
  return rows[0]
}

const SUB_SELECT = `
  SELECT s.id, s.tenant_id AS "tenantId", s.tier_id AS "tierId", s.tier_name AS "tierName", s.tier_kind AS "tierKind",
         s.status, s.starts_at AS "startsAt", s.ends_at AS "endsAt", s.changed_by AS "changedBy", s.created_at AS "createdAt"
  FROM billing_subscriptions s
`

async function currentSubscription(client, tenantId, status = 'active') {
  const { rows } = await client.query(`${SUB_SELECT} WHERE s.tenant_id = $1 AND s.status = $2`, [tenantId, status])
  return rows[0] || null
}

// The Upcoming invoice of a subscription is the next billing date. Used to schedule a plan change.
async function nextBillingDate(client, sub) {
  const { rows } = await client.query(
    `SELECT issue_date::text AS "issueDate" FROM billing_invoices
     WHERE subscription_id = $1 AND status = 'upcoming' ORDER BY issue_date LIMIT 1`,
    [sub.id],
  )
  return rows[0]?.issueDate || null
}

// Creates the invoices a newly started subscription needs. Free tiers create none (spec 5.5).
// Creates the first invoice of a plan. Returns its id: the plan goes live when that invoice is paid.
// Returns null when no invoice is due now.
async function startInvoices(client, sub, tier, startsAt, actor) {
  const type = tier.kind === 'standard' ? 'subscription' : tier.kind
  if (tier.kind === 'enterprise') {
    // Only the first milestone is invoiced when the licence starts (Flow 8.1 and 8.2).
    return issueNextMilestone(client, sub, tier, startsAt)
  }
  // A free plan (standard or custom) gets its own PKR 0 invoice, recorded as Paid (Flow 1 step 7).
  if (tier.price <= 0) {
    const row = await insertInvoice(client, {
      sub, tier, type, amount: 0, issueDate: startsAt, dueDate: startsAt, paidAt: startsAt,
      periodStart: startsAt, periodEnd: dayBefore(addCycle(startsAt, tier.billingCycle || 'monthly')), status: 'paid',
      items: [{ description: `${tier.name} (free)`, amount: 0 }],
    })
    return row.id
  }
  if (tier.price <= 0 || !tier.billingCycle) return null
  const issue = startsAt
  const periodStart = startsAt
  const periodEnd = dayBefore(addCycle(periodStart, tier.billingCycle))
  const row = await insertInvoice(client, {
    sub, tier, type, amount: tier.price, issueDate: issue, dueDate: addDays(issue, await paymentTerm(client)),
    periodStart, periodEnd, status: 'unpaid',
    items: [{ description: `${tier.name} (${periodStart} to ${periodEnd})`, amount: tier.price }],
  })
  await createUpcoming(client, sub, tier, addCycle(periodStart, tier.billingCycle))
  return row.id
}

async function createUpcoming(client, sub, tier, periodStart) {
  if (tier.kind === 'enterprise' || tier.price <= 0 || !tier.billingCycle) return
  const type = tier.kind === 'standard' ? 'subscription' : tier.kind
  const periodEnd = dayBefore(addCycle(periodStart, tier.billingCycle))
  await insertInvoice(client, {
    sub, tier, type, amount: tier.price, issueDate: periodStart, dueDate: addDays(periodStart, await paymentTerm(client)),
    periodStart, periodEnd, status: 'upcoming',
    items: [{ description: `${tier.name} (${periodStart} to ${periodEnd})`, amount: tier.price }],
  })
}

// Money for a plan change inside a paid period (immediate or chosen time).
// Upgrade: the difference is invoiced now. Downgrade: the difference is kept as credit for the next invoice.
// The old plan's upcoming invoice is cancelled; the new plan's invoice starts at the old next billing date.
async function adjustForChange(client, { oldSub, oldTier, newSub, newTier, at, dueDays = null }) {
  const nextDate = await nextBillingDate(client, oldSub)
  await client.query(`UPDATE billing_invoices SET status = 'cancelled', reason = 'Plan changed' WHERE subscription_id = $1 AND status = 'upcoming'`, [oldSub.id])
  const { charge, credit } = changeAmounts({ oldPrice: oldTier.price, newPrice: newTier.price })
  const atDate = isoDate(at)
  const periodEnd = nextDate ? dayBefore(nextDate) : atDate
  const breakdown = `${oldTier.name} PKR ${oldTier.price} to ${newTier.name} PKR ${newTier.price}`
  let invoiceId = null
  if (charge > 0) {
    invoiceId = (await insertInvoice(client, {
      sub: newSub, tier: newTier, type: newTier.kind === 'standard' ? 'subscription' : newTier.kind,
      amount: charge, issueDate: atDate, dueDate: addDays(atDate, dueDays ?? (await paymentTerm(client))),
      periodStart: atDate, periodEnd, status: 'unpaid',
      items: [{ description: `Plan change adjustment (${breakdown})`, amount: charge }],
    })).id
  }
  if (credit > 0) {
    await client.query(`UPDATE billing_subscriptions SET credit = $2 WHERE id = $1`, [newSub.id, credit])
  }
  if (nextDate) await createUpcoming(client, newSub, newTier, nextDate)
  return { charge, credit, breakdown, invoiceId }
}

async function paymentTerm(client) {
  const { rows } = await client.query(`SELECT payment_term_days FROM billing_settings WHERE id = 1`)
  return rows[0]?.payment_term_days ?? TERM_DEFAULT
}

async function insertInvoice(client, inv) {
  const { rows } = await client.query(
    `INSERT INTO billing_invoices (
       tenant_id, tracking_id, display_id, subscription_id, plan_name, invoice_type, price, source, status,
       period_start, period_end, issue_date, due_date, billed_at, items, billing_cycle, currency, paid_at, payment_method
     ) VALUES (
       $1, 'BIL-' || nextval('billing_invoice_seq')::text, 'BIL-' || to_char(now(), 'YYYY') || '-' || lpad(nextval('billing_invoice_seq')::text, 4, '0'),
       $2, $3, $4, $5, 'billing', $6, $7, $8, $9, $10, $11::date, $12::jsonb, $13, 'PKR', $14::date, $15
     ) RETURNING id, display_id AS "displayId"`,
    [
      inv.sub.tenantId, inv.sub.id, inv.tier.name, inv.type, inv.amount, inv.status,
      inv.periodStart, inv.periodEnd, inv.issueDate, inv.dueDate, inv.issueDate,
      JSON.stringify(inv.items), inv.tier.billingCycle, inv.paidAt || null, inv.paidAt ? 'Other' : null,
    ],
  )
  const row = rows[0]
  if (inv.status === 'paid') {
    await queueNotice(client, {
      tenantId: inv.sub.tenantId, invoiceId: row.id, key: `free:${row.id}`, template: 'free_plan',
      vars: { invoiceId: row.displayId, plan: inv.tier.name },
    })
  }
  if (inv.status === 'unpaid') {
    await queueNotice(client, {
      tenantId: inv.sub.tenantId, invoiceId: row.id, key: `issued:${row.id}`, template: 'issued',
      vars: {
        invoiceId: row.displayId, plan: inv.tier.name,
        period: inv.periodStart ? `${inv.periodStart} to ${inv.periodEnd}` : 'one-time license',
        amount: inv.amount, dueDate: inv.dueDate || inv.issueDate,
      },
    })
  }
  return row
}

// Starts a subscription on `tier` at `startsAt`. Returns the new subscription row. It keeps its own copy of the terms.
async function activate(client, tenantId, tier, startsAt, status, actor) {
  const { rows } = await client.query(
    `INSERT INTO billing_subscriptions (tenant_id, tier_id, tier_name, tier_kind, status, starts_at, changed_by,
                                        price_snapshot, billing_cycle_snapshot, limits_snapshot)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb) RETURNING id, tenant_id AS "tenantId"`,
    [tenantId, tier.id, tier.name, tier.kind, status, startsAt, actor, tier.price, tier.billingCycle || null, JSON.stringify(tier.limits)],
  )
  return { id: rows[0].id, tenantId: rows[0].tenantId, tierId: tier.id }
}

// The terms a subscription is billed and enforced on: its own copy, not the tier's latest values.
async function subscriptionTerms(client, sub) {
  const { rows: [r] } = await client.query(
    `SELECT t.id, t.name, t.kind, t.tenant_id AS "tenantId", s.price_snapshot::float8 AS price,
            s.billing_cycle_snapshot AS "billingCycle", s.limits_snapshot AS limits
     FROM billing_subscriptions s JOIN billing_tiers t ON t.id = s.tier_id WHERE s.id = $1`,
    [sub.id],
  )
  return r || null
}

// Copies the tier's current terms into the subscription (the start of a billing cycle). Returns whether the limits changed.
async function refreshSnapshot(client, subId, tier) {
  const { rows: [cur] } = await client.query(
    `SELECT (limits_snapshot IS DISTINCT FROM $2::jsonb) AS "limitsChanged" FROM billing_subscriptions WHERE id = $1`,
    [subId, JSON.stringify(tier.limits)],
  )
  await client.query(
    `UPDATE billing_subscriptions SET price_snapshot = $2, billing_cycle_snapshot = $3, limits_snapshot = $4::jsonb,
            tier_name = $5, terms_effective_on = NULL WHERE id = $1`,
    [subId, tier.price, tier.billingCycle || null, JSON.stringify(tier.limits), tier.name],
  )
  return { limitsChanged: Boolean(cur?.limitsChanged) }
}

// Change a company's plan (D22, D23, D34, D40 to D42).
// Paid plan, no option: starts at the next billing date (D22); nothing charged or credited now.
// Paid plan, immediate: starts now; the difference is invoiced (upgrade) or kept as credit (downgrade).
// Paid plan, chosen time: must be in the future and no later than the next billing date; same money rules then.
// Free or no plan: starts now with a full first invoice (a free plan gets a Paid PKR 0 invoice).
// A plan goes live when its activation invoice is paid. With nothing due now (free, a downgrade, no charge), it goes live at once.
async function markLiveOrPending(client, sub, invoiceId, at) {
  if (invoiceId) {
    const { rows } = await client.query(`SELECT status FROM billing_invoices WHERE id = $1`, [invoiceId])
    if (rows[0]?.status !== "paid") {
      await client.query(`UPDATE billing_subscriptions SET activation_invoice_id = $2 WHERE id = $1`, [sub.id, invoiceId])
      return
    }
  }
  await goLive(client, sub.tenantId, sub.id, at)
}

// A subscription is in force once its first invoice is paid (live_at is set then).
async function isLive(client, subId) {
  const { rows: [r] } = await client.query(`SELECT live_at FROM billing_subscriptions WHERE id = $1`, [subId])
  return Boolean(r?.live_at)
}

// D2: a plan change made while the previous change is still unpaid (for example an immediate upgrade whose adjustment
// is unpaid) drops that unpaid plan. Its unpaid, overdue and upcoming invoices are cancelled, so the company is not billed
// for a plan it has left. The plan it last paid for is brought back as the basis of the new change, so the difference
// and the credit are worked out from what was paid. Returns that basis, or null when the company never had a paid plan.
async function dropUnpaidPlan(client, unpaid) {
  const { rows: [basis] } = await client.query(
    `${SUB_SELECT} WHERE s.tenant_id = $1 AND s.status = 'ended' AND s.live_at IS NOT NULL ORDER BY s.live_at DESC LIMIT 1`,
    [unpaid.tenantId],
  )
  if (!basis) return null
  await client.query(
    `UPDATE billing_invoices SET status = 'cancelled', reason = 'Plan changed' WHERE subscription_id = $1 AND status IN ('unpaid', 'overdue', 'upcoming')`,
    [unpaid.id],
  )
  await client.query(`UPDATE billing_subscriptions SET status = 'ended', ends_at = now(), activation_invoice_id = NULL WHERE id = $1`, [unpaid.id])
  // The paid plan is in force again: its cancelled next invoice comes back, so its billing date is kept.
  await client.query(`UPDATE billing_subscriptions SET status = 'active', ends_at = NULL WHERE id = $1`, [basis.id])
  await client.query(
    `UPDATE billing_invoices SET status = 'upcoming', reason = NULL
     WHERE subscription_id = $1 AND status = 'cancelled' AND reason = 'Plan changed' AND issue_date >= $2::date`,
    [basis.id, isoDate(new Date())],
  )
  return basis
}

async function assignPlanTx(tenantId, tierId, actor, { startsAt, immediate = false } = {}) {
  return withTransaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('billing:' || $1))`, [tenantId])
    await settleTx(client)
    const company = await loadCompany(client, tenantId)
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('billing:tier:' || $1))`, [tierId])
    const tier = await loadTier(client, tierId)
    if (!tier) throw httpError(404, 'Tier not found.')
    if (tier.kind === 'standard' && tier.status !== 'active') throw httpError(409, 'This tier is inactive and cannot be assigned.')
    if (tier.kind !== 'standard' && tier.tenantId !== tenantId) throw httpError(409, 'This custom tier belongs to another company.')

    let current = await currentSubscription(client, tenantId)
    if (current?.tierId === tier.id) throw httpError(409, 'The company is already on this plan.')
    if (current && !(await isLive(client, current.id))) {
      const basis = await dropUnpaidPlan(client, current)
      if (basis) {
        await audit(client, actor, 'Unpaid plan change cancelled', 'company', tenantId, company.name, { tier: current.tierName }, { tier: basis.tierName })
        current = basis
        if (current.tierId === tier.id) throw httpError(409, 'The company is already on this plan.')
      }
    }

    const scheduled = await currentSubscription(client, tenantId, 'scheduled')
    if (scheduled) {
      // D3: a replaced scheduled change leaves a record, so the history shows what was dropped.
      await audit(client, actor, 'Scheduled plan change replaced', 'company', tenantId, company.name, { tier: scheduled.tierName }, null)
      await client.query(`DELETE FROM billing_invoices WHERE subscription_id = $1 AND status = 'upcoming'`, [scheduled.id])
      await client.query(`DELETE FROM billing_subscriptions WHERE id = $1`, [scheduled.id])
    }

    const now = new Date()
    let start = startsAt ? new Date(startsAt) : now
    let replaces = null
    let currentTier = null
    let adjusts = false
    let endNow = false
    let detail = ''
    if (current) {
      currentTier = await subscriptionTerms(client, current)
      const paid = currentTier && currentTier.price > 0 && currentTier.kind !== 'enterprise'
      if (paid) {
        replaces = current
        const next = await nextBillingDate(client, current)
        // A standard plan always starts at the next billing cycle, with no option (rule: standard to standard).
        if (tier.kind === 'standard' && (immediate || startsAt)) {
          throw httpError(422, 'A standard plan starts at the next billing cycle. Immediate and chosen-time changes are for custom plans only.')
        }
        if (immediate) {
          start = now
          adjusts = true
          endNow = true
        } else if (startsAt) {
          if (start <= now) throw httpError(422, 'The chosen time must be in the future. Use immediate to change now.')
          if (!next || isoDate(start) > next) throw httpError(422, `The chosen date cannot be later than the next billing date (${next || 'not set'}).`)
          adjusts = true
        } else {
          start = next ? new Date(`${next}T00:00:00Z`) : start
          // Upcoming invoice of the old plan is cancelled (rules R10).
          await client.query(
            `UPDATE billing_invoices SET status = 'cancelled', reason = 'Plan changed' WHERE subscription_id = $1 AND status = 'upcoming'`,
            [current.id],
          )
        }
      } else {
        await client.query(`UPDATE billing_subscriptions SET status = 'ended', ends_at = now() WHERE id = $1`, [current.id])
      }
    }

    const startDate = start.toISOString()
    const isScheduled = Boolean(replaces) && !endNow
    // The old plan ends before the new one starts, so only one plan is active at a time.
    if (endNow) await client.query(`UPDATE billing_subscriptions SET status = 'ended', ends_at = $2 WHERE id = $1`, [current.id, startDate])
    const sub = await activate(client, tenantId, tier, startDate, isScheduled ? 'scheduled' : 'active', actor)
    if (adjusts) {
      await client.query(`UPDATE billing_subscriptions SET adjusts_period = true WHERE id = $1`, [sub.id])
    }
    if (endNow) {
      const r = await adjustForChange(client, { oldSub: current, oldTier: currentTier, newSub: { ...sub, tenantId }, newTier: tier, at: start, dueDays: 2 })
      detail = r.charge > 0
        ? `An adjustment of PKR ${r.charge} is invoiced now (${r.breakdown}).`
        : `PKR ${r.credit} is kept as credit and applied to your next invoice (${r.breakdown}).`
      // Moving onto a free plan also issues its PKR 0 invoice, recorded as Paid.
      const freeInvoiceId = tier.price <= 0 ? await startInvoices(client, { ...sub, tenantId }, tier, isoDate(startDate), actor) : null
      await markLiveOrPending(client, { ...sub, tenantId }, freeInvoiceId || r.invoiceId, start)
    } else if (isScheduled && adjusts) {
      detail = `The change takes effect on ${isoDate(start)}. The price adjustment is invoiced or credited at that time.`
    } else if (isScheduled) {
      detail = `The new price applies from ${isoDate(start)}.`
    } else if (!replaces) {
      const invoiceId = await startInvoices(client, { ...sub, tenantId }, tier, isoDate(startDate), actor)
      await markLiveOrPending(client, { ...sub, tenantId }, invoiceId, start)
    }
    await audit(
      client, actor, replaces ? (endNow ? 'Plan changed now' : 'Plan change scheduled') : 'Plan assigned', 'company', tenantId, company.name,
      current ? { tier: current.tierName } : null,
      { tier: tier.name, kind: tier.kind, startsOn: isoDate(startDate), option: endNow ? 'immediate' : adjusts ? 'chosen' : replaces ? 'next_cycle' : 'new' },
    )
    await queueNotice(client, {
      tenantId, key: `plan:${sub.id}`, template: 'plan_changed',
      vars: { plan: tier.name, effectiveOn: isoDate(startDate), detail },
    })
    return { subscriptionId: sub.id, scheduledFor: isScheduled ? isoDate(startDate) : null }
  })
}

async function createCustomTierTx(tenantId, input, actor) {
  const { price, billingCycle } = normalizePrice(input.price, input.billingCycle)
  const limits = normalizeLimits(input.limits)
  return withTransaction(async (client) => {
    const company = await loadCompany(client, tenantId)
    const name = String(input.name || '').trim() || `${company.name} Custom`
    const { rows } = await client.query(
      `INSERT INTO billing_tiers (name, kind, tenant_id, description, price, billing_cycle, limits, status)
       VALUES ($1, 'custom', $2, $3, $4, $5, $6, 'active') RETURNING id`,
      [name, tenantId, String(input.description || '').trim(), price, billingCycle, limits],
    )
    const tier = await loadTier(client, rows[0].id)
    await audit(client, actor, 'Custom tier created', 'tier', tier.id, `${tier.name} (${company.name})`, null, tierSnapshot(tier))
    if (input.assignNow) await assignInTx(client, tenantId, tier, actor)
    return tier
  })
}

// Used inside a transaction that already holds the company lock.
async function assignInTx(client, tenantId, tier, actor) {
  const current = await currentSubscription(client, tenantId)
  if (current) {
    await client.query(`UPDATE billing_subscriptions SET status = 'ended', ends_at = now() WHERE id = $1`, [current.id])
    await client.query(`UPDATE billing_invoices SET status = 'cancelled', reason = 'Plan changed' WHERE subscription_id = $1 AND status = 'upcoming'`, [current.id])
  }
  const today = isoDate(new Date())
  const now = new Date().toISOString()
  const sub = await activate(client, tenantId, tier, now, 'active', actor)
  const invoiceId = await startInvoices(client, { ...sub, tenantId }, tier, today, actor)
  await markLiveOrPending(client, { ...sub, tenantId }, invoiceId, now)
  await queueNotice(client, { tenantId, key: `plan:${sub.id}`, template: 'plan_changed', vars: { plan: tier.name, effectiveOn: today } })
  await audit(client, actor, 'Custom plan assigned', 'company', tenantId, tier.name, current ? { tier: current.tierName } : null, { tier: tier.name })
}

// ---- Enterprise White-Label License (Flow 8) ----------------------------------------------
// The fee is split into named milestones. Each milestone is invoiced on its own.
// Money is compared in whole paisa so that the milestones add up exactly to the fee.

const toPaisa = (x) => Math.round(Number(x) * 100)
const isWholePaisa = (x) => Math.abs(Number(x) * 100 - toPaisa(x)) < 1e-6
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const UNLIMITED_ALL = () => Object.fromEntries(LIMIT_KEYS.map((key) => [key, { unlimited: true }]))

// Checks the milestone list against the fee. With no milestones, the whole fee is one milestone.
export function normalizeMilestones(input, fee) {
  if (!isWholePaisa(fee)) throw httpError(422, 'The licence fee can have at most 2 decimal places.')
  const list = Array.isArray(input) && input.length ? input : [{ name: 'Licence fee', amount: fee, note: '' }]
  const out = list.map((m, i) => {
    const name = String(m?.name || '').trim()
    if (!name) throw httpError(422, `Name milestone ${i + 1}.`)
    const amount = Number(m?.amount)
    if (!(amount > 0)) throw httpError(422, `Enter an amount greater than 0 for "${name}".`)
    if (!isWholePaisa(amount)) throw httpError(422, `The amount for "${name}" can have at most 2 decimal places.`)
    return { seq: i + 1, name, amount, note: String(m?.note || '').trim() }
  })
  const total = out.reduce((sum, m) => sum + toPaisa(m.amount), 0)
  if (total !== toPaisa(fee)) {
    throw httpError(422, `The milestones add up to ${(total / 100).toFixed(2)}. They must equal the licence fee of ${Number(fee).toFixed(2)}.`)
  }
  return out
}

// Refused if the first payment is due after the licence issue date (Flow 8.4).
function checkDueWithinIssueDate(dueDate, licenseIssueDate) {
  if (licenseIssueDate && dueDate > licenseIssueDate) {
    throw httpError(422, 'The payment term puts the due date after the licence issue date. Set an earlier due date or a later licence issue date.')
  }
}

// Runs fn in the caller's transaction when one is given (Add Company saves company and licence together), else in its own.
const inTx = (client, fn) => (client ? fn(client) : withTransaction(fn))

async function createEnterpriseLicenseTx(tenantId, input, actor, existingClient = null) {
  const fee = Number(input.fee)
  if (!(fee > 0)) throw httpError(422, 'Enter a fee greater than 0.')
  const licenseName = String(input.licenseName || '').trim()
  if (!licenseName) throw httpError(422, 'Enter a license name.')
  const productName = String(input.productName || '').trim()
  if (!productName) throw httpError(422, 'Enter the white-label product name.')
  const today = isoDate(new Date())
  const licenseIssueDate = String(input.licenseIssueDate || '')
  if (!DATE_RE.test(licenseIssueDate)) throw httpError(422, 'Choose the licence issue date.')
  if (licenseIssueDate <= today) throw httpError(422, 'The licence issue date must be after today.')
  const deliveryType = ['hosting', 'source_code'].includes(input.deliveryType) ? input.deliveryType : null
  const milestones = normalizeMilestones(input.milestones, fee)
  // The contract PDF is sent with the first milestone invoice (Flow 8.1).
  const contract = parseLicensePdf(input.contractPdf, 'contract')
  const nda = parseLicensePdf(input.ndaPdf, 'NDA')
  const whiteLabel = {
    productName,
    domain: String(input.domain || '').trim(),
    brandColour: input.brandColour || '#2563eb',
    environmentNotes: String(input.environmentNotes || '').trim(),
    logoUrl: input.logoUrl || null,
  }
  // Limits default to Unlimited. A licence can also be given numeric limits (Flow 8.1).
  const limits = input.limits ? normalizeLimits(input.limits) : UNLIMITED_ALL()
  return inTx(existingClient, async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('billing:' || $1))`, [tenantId])
    const company = await loadCompany(client, tenantId)
    const { rows } = await client.query(
      `INSERT INTO billing_tiers (name, kind, tenant_id, description, price, billing_cycle, limits, status, white_label, license_issue_date, delivery_type)
       VALUES ($1, 'enterprise', $2, $3, $4, 'one_time', $5, 'active', $6, $7::date, $8) RETURNING id`,
      [licenseName, tenantId, whiteLabel.environmentNotes, fee, limits, whiteLabel, licenseIssueDate, deliveryType],
    )
    const tierId = rows[0].id
    await storeLicenseFile(client, { tierId, tenantId, kind: 'contract', file: contract, actor })
    await storeLicenseFile(client, { tierId, tenantId, kind: 'nda', file: nda, actor })
    for (const m of milestones) {
      await client.query(
        `INSERT INTO billing_license_milestones (tier_id, tenant_id, seq, name, amount, note) VALUES ($1, $2, $3, $4, $5, $6)`,
        [tierId, tenantId, m.seq, m.name, m.amount, m.note],
      )
    }
    const tier = await loadTier(client, tierId)
    // Flow 8.2: an existing company chooses when the licence takes effect. A company with no current plan starts at once.
    const current = await currentSubscription(client, tenantId)
    const effective = current ? (input.effectiveFrom || 'immediate') : 'immediate'
    if (!['immediate', 'next_cycle', 'chosen'].includes(effective)) throw httpError(422, 'Choose when the licence takes effect.')
    const waiting = await currentSubscription(client, tenantId, 'scheduled')
    if (waiting) {
      await client.query(`DELETE FROM billing_invoices WHERE subscription_id = $1 AND status = 'upcoming'`, [waiting.id])
      await client.query(`DELETE FROM billing_subscriptions WHERE id = $1`, [waiting.id])
    }
    let startDate = effective === 'next_cycle' ? await nextBillingDate(client, current) : null
    if (effective === 'next_cycle' && !startDate) startDate = today // a free plan has no billing date: the licence starts now
    if (effective === 'chosen') {
      const at = new Date(input.startsAt)
      if (Number.isNaN(at.getTime())) throw httpError(422, 'Choose the start date and time.')
      if (at.getTime() <= Date.now()) throw httpError(422, 'The start date and time must be in the future.')
      startDate = isoDate(at)
    }
    if (current && startDate && (effective === 'chosen' || startDate !== today)) {
      // The licence starts later: the current plan stays in force until then. Nothing is invoiced before the start.
      if (licenseIssueDate <= startDate) throw httpError(422, 'The licence issue date must be after the start date.')
      checkDueWithinIssueDate(addDays(startDate, await paymentTerm(client)), licenseIssueDate)
      const startsAt = effective === 'chosen' ? new Date(input.startsAt).toISOString() : `${startDate}T00:00:00.000Z`
      const sub = await activate(client, tenantId, tier, startsAt, 'scheduled', actor)
      await queueNotice(client, { tenantId, key: `plan:${sub.id}`, template: 'plan_changed', vars: { plan: tier.name, effectiveOn: startDate } })
      await audit(client, actor, 'Enterprise license scheduled', 'tier', tier.id, `${licenseName} (${company.name})`, { tier: current.tierName }, { startsAt, licenseIssueDate })
      return tier
    }
    if (current) {
      await client.query(`UPDATE billing_subscriptions SET status = 'ended', ends_at = now() WHERE id = $1`, [current.id])
      await client.query(`UPDATE billing_invoices SET status = 'cancelled', reason = 'Plan changed' WHERE subscription_id = $1 AND status = 'upcoming'`, [current.id])
    }
    const now = new Date().toISOString()
    const sub = await activate(client, tenantId, tier, now, 'active', actor)
    const invoiceId = await startInvoices(client, { ...sub, tenantId }, tier, today, actor)
    await markLiveOrPending(client, { ...sub, tenantId }, invoiceId, now)
    await queueNotice(client, { tenantId, key: `plan:${sub.id}`, template: 'plan_changed', vars: { plan: tier.name, effectiveOn: today } })
    await audit(client, actor, 'Enterprise license created', 'tier', tier.id, `${licenseName} (${company.name})`, null,
      { price: fee, licenseIssueDate, milestones: milestones.map((m) => ({ name: m.name, amount: m.amount })), deliveryType })
    return tier
  })
}

// Issues the milestone's invoice. The due date is the payment term after issue, and must not pass the licence issue date.
async function issueMilestone(client, { tenantId, subId }, tier, milestone, issueDate) {
  const dueDate = addDays(issueDate, await paymentTerm(client))
  checkDueWithinIssueDate(dueDate, tier.licenseIssueDate)
  const row = await insertInvoice(client, {
    sub: { id: subId, tenantId }, tier, type: 'enterprise', amount: milestone.amount, issueDate, dueDate,
    periodStart: null, periodEnd: null, status: 'unpaid',
    items: [{ description: `${tier.name}: ${milestone.name}`, amount: milestone.amount }],
  })
  await client.query(`UPDATE billing_license_milestones SET invoice_id = $2, updated_at = now() WHERE id = $1`, [milestone.id, row.id])
  return row.id
}

// Called when a licence starts: only the first milestone is invoiced now. The rest wait for a send date.
async function issueNextMilestone(client, sub, tier, startsAt) {
  const { rows } = await client.query(
    `SELECT id, name, amount::float8 AS amount FROM billing_license_milestones WHERE tier_id = $1 AND invoice_id IS NULL ORDER BY seq LIMIT 1`,
    [tier.id],
  )
  if (!rows[0]) return null
  return issueMilestone(client, { tenantId: sub.tenantId, subId: sub.id }, tier, rows[0], startsAt)
}

// Daily job: milestones whose send date has come are invoiced on that date.
async function issueScheduledMilestones(client, today) {
  const { rows } = await client.query(
    `SELECT m.id, m.tier_id AS "tierId", m.tenant_id AS "tenantId", m.name, m.amount::float8 AS amount, m.send_on::text AS "sendOn"
     FROM billing_license_milestones m
     WHERE m.invoice_id IS NULL AND m.send_on IS NOT NULL AND m.send_on <= $1::date
     ORDER BY m.send_on, m.seq`,
    [today],
  )
  for (const m of rows) {
    const sub = await currentSubscription(client, m.tenantId)
    if (!sub) continue
    const tier = await loadTier(client, m.tierId)
    await issueMilestone(client, { tenantId: m.tenantId, subId: sub.id }, tier, m, m.sendOn)
  }
}

// Progress of a licence: each milestone's status, paid count, and whether it is fully paid.
// A milestone is 'scheduled' until it is issued; after that it takes its invoice's status.
// The licence ID printed on the badge and the invoices: LIC- and the first eight characters of the tier ID.
export const licenceIdOf = (tierId) => `LIC-${String(tierId).slice(0, 8).toUpperCase()}`

export async function licenseSummary(db, tierId) {
  const { rows: [tier] } = await db.query(
    `SELECT id, name, price::float8 AS fee, license_issue_date::text AS "issueDate", delivery_type AS "deliveryType", white_label AS "whiteLabel", limits
     FROM billing_tiers WHERE id = $1`,
    [tierId],
  )
  if (!tier) return null
  const { rows } = await db.query(
    `SELECT m.id, m.seq, m.name, m.amount::float8 AS amount, m.note, m.send_on::text AS "sendOn", m.invoice_id AS "invoiceId",
            i.status AS "invoiceStatus", i.display_id AS "invoiceDisplayId", i.due_date::text AS "dueDate", i.paid_at::text AS "paidAt"
     FROM billing_license_milestones m LEFT JOIN billing_invoices i ON i.id = m.invoice_id
     WHERE m.tier_id = $1 ORDER BY m.seq`,
    [tierId],
  )
  const milestones = rows.map((m) => ({ ...m, status: m.invoiceId ? m.invoiceStatus : 'scheduled' }))
  const paidCount = milestones.filter((m) => m.status === 'paid').length
  const fullyPaid = milestones.length > 0 && paidCount === milestones.length
  const today = isoDate(new Date())
  const files = await licenseFileMeta(db, tier.id)
  return {
    tierId: tier.id, licenceId: licenceIdOf(tier.id), name: tier.name, fee: tier.fee, issueDate: tier.issueDate, deliveryType: tier.deliveryType,
    whiteLabel: tier.whiteLabel, limits: withBranchRoleLimits(tier.limits || {}), milestones, paidCount, total: milestones.length, fullyPaid, files,
    incompleteAtIssueDate: Boolean(tier.issueDate && tier.issueDate < today && !fullyPaid),
  }
}

// After a milestone invoice is paid: says which milestone comes next and whether the Super Admin must give its send date.
async function nextMilestoneAfterPayment(client, invoiceId) {
  const { rows: [m] } = await client.query(`SELECT tier_id AS "tierId" FROM billing_license_milestones WHERE invoice_id = $1`, [invoiceId])
  if (!m) return null
  const summary = await licenseSummary(client, m.tierId)
  const next = summary.milestones.find((x) => x.status === 'scheduled') || null
  return { ...summary, nextMilestone: next, needsNextDate: Boolean(next && !next.sendOn) }
}

// Super Admin sets the send date of the next milestone, and may rebalance the unissued milestone prices.
// Later milestones absorb the change: the list must add up to the fee. The last milestone cannot be edited.
async function scheduleMilestoneTx(id, input, actor) {
  const { rows: [head] } = await query(`SELECT tenant_id AS "tenantId" FROM billing_license_milestones WHERE id = $1`, [id])
  if (!head) throw httpError(404, 'Milestone not found.')
  return withTransaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('billing:' || $1))`, [head.tenantId])
    const { rows: all } = await client.query(
      `SELECT m.id, m.seq, m.name, m.amount::float8 AS amount, m.note, m.invoice_id AS "invoiceId", m.tier_id AS "tierId"
       FROM billing_license_milestones m WHERE m.tier_id = (SELECT tier_id FROM billing_license_milestones WHERE id = $1) ORDER BY m.seq`,
      [id],
    )
    const m = all.find((x) => x.id === id)
    const tier = await loadTier(client, m.tierId)
    if (!tier || tier.kind !== 'enterprise') throw httpError(409, 'Only an enterprise licence has milestones.')
    if (m.invoiceId) throw httpError(409, 'This milestone is already issued. Issued milestones cannot be changed.')
    const earlierUnpaid = await client.query(
      `SELECT count(*)::int AS n FROM billing_license_milestones x LEFT JOIN billing_invoices i ON i.id = x.invoice_id
       WHERE x.tier_id = $1 AND x.seq < $2 AND COALESCE(i.status, '') <> 'paid'`,
      [m.tierId, m.seq],
    )
    if (earlierUnpaid.rows[0].n > 0) throw httpError(409, 'The previous milestone must be paid before this one is scheduled.')

    const today = isoDate(new Date())
    const sendOn = String(input.sendOn || '')
    if (!DATE_RE.test(sendOn)) throw httpError(422, 'Choose the date to send this milestone.')
    if (sendOn < today) throw httpError(422, 'The date cannot be in the past.')
    if (tier.licenseIssueDate && sendOn > tier.licenseIssueDate) throw httpError(422, 'The date cannot be after the licence issue date.')

    // Rebalance: the new prices apply to unissued milestones other than the last. The last milestone is the remainder,
    // so it is worked out from the fee and cannot be typed in.
    const changes = Array.isArray(input.amounts) ? input.amounts : []
    const last = all[all.length - 1]
    const amountOf = new Map(all.map((x) => [x.id, x.amount]))
    for (const c of changes) {
      const row = all.find((x) => x.id === c.id)
      if (!row) throw httpError(422, 'A milestone in the list does not belong to this licence.')
      if (row.id === last.id) throw httpError(422, 'The last milestone is the remaining amount and cannot be changed.')
      if (row.invoiceId) throw httpError(409, `"${row.name}" is already issued and cannot be changed.`)
      const amount = Number(c.amount)
      if (!(amount > 0) || !isWholePaisa(amount)) throw httpError(422, `Enter a valid amount for "${row.name}".`)
      amountOf.set(row.id, amount)
    }
    const others = all.slice(0, -1).reduce((sum, x) => sum + toPaisa(amountOf.get(x.id)), 0)
    const remainder = toPaisa(tier.price) - others
    if (last.invoiceId && remainder !== toPaisa(last.amount)) {
      throw httpError(409, `"${last.name}" is already issued. The other milestones must add up to the rest of the fee.`)
    }
    if (remainder <= 0) {
      throw httpError(422, `The other milestones add up to ${(others / 100).toFixed(2)}, which leaves nothing for "${last.name}" out of the licence fee of ${Number(tier.price).toFixed(2)}.`)
    }
    amountOf.set(last.id, remainder / 100)
    for (const [mid, amount] of amountOf) {
      if (mid !== m.id && amount === all.find((x) => x.id === mid).amount) continue
      await client.query(`UPDATE billing_license_milestones SET amount = $2, updated_at = now() WHERE id = $1`, [mid, amount])
    }
    if (typeof input.note === 'string') {
      await client.query(`UPDATE billing_license_milestones SET note = $2, updated_at = now() WHERE id = $1`, [id, input.note.trim()])
    }
    await client.query(`UPDATE billing_license_milestones SET send_on = $2::date, updated_at = now() WHERE id = $1`, [id, sendOn])
    const dueDate = addDays(sendOn, await paymentTerm(client))
    checkDueWithinIssueDate(dueDate, tier.licenseIssueDate)

    if (sendOn === today) {
      const sub = await currentSubscription(client, head.tenantId)
      if (sub) {
        const fresh = { id, name: m.name, amount: amountOf.get(id) }
        await issueMilestone(client, { tenantId: head.tenantId, subId: sub.id }, tier, fresh, today)
      }
    }
    await audit(client, actor, 'Milestone scheduled', 'tier', tier.id, `${m.name} (${tier.name})`, null, { sendOn, amounts: Object.fromEntries(amountOf) })
    return licenseSummary(client, tier.id)
  })
}

// Every enterprise licence with its milestone progress, for the Invoices module.
export async function listLicenses() {
  const { rows } = await query(
    `SELECT t.id, t.tenant_id AS "companyId", tn.name AS "companyName", tn.display_id AS "companyRef", t.status
     FROM billing_tiers t LEFT JOIN tenants tn ON tn.id = t.tenant_id
     WHERE t.kind = 'enterprise' ORDER BY t.created_at DESC`,
  )
  const out = []
  for (const r of rows) {
    const summary = await licenseSummary({ query }, r.id)
    out.push({ ...summary, companyId: r.companyId, companyName: r.companyName, companyRef: r.companyRef, status: r.status })
  }
  return out
}

// Company's plan view for the Subscription tab.
export async function companyPlan(tenantId) {
  const { rows: [company] } = await query(`SELECT id, name, display_id AS "ref" FROM tenants WHERE id = $1`, [tenantId])
  if (!company) throw httpError(404, 'Company not found.')
  const { rows: current } = await query(
    `SELECT s.id, s.tier_id AS "tierId", s.tier_name AS "tierName", s.tier_kind AS "tierKind", s.starts_at AS "startsAt",
            s.price_snapshot::float8 AS price, s.billing_cycle_snapshot AS "billingCycle", s.limits_snapshot AS limits, t.white_label AS "whiteLabel",
            t.provisioning_status AS "provisioningStatus"
     FROM billing_subscriptions s JOIN billing_tiers t ON t.id = s.tier_id
     WHERE s.tenant_id = $1 AND s.status = 'active'`,
    [tenantId],
  )
  const { rows: scheduled } = await query(
    `SELECT s.tier_name AS "tierName", s.starts_at AS "startsAt" FROM billing_subscriptions s
     WHERE s.tenant_id = $1 AND s.status = 'scheduled'`,
    [tenantId],
  )
  const { rows: history } = await query(
    `SELECT s.tier_name AS "tierName", s.tier_kind AS "tierKind", s.status, s.starts_at AS "startsAt", s.ends_at AS "endsAt", s.changed_by AS "changedBy"
     FROM billing_subscriptions s WHERE s.tenant_id = $1 ORDER BY s.starts_at DESC LIMIT 50`,
    [tenantId],
  )
  const { rows: upcoming } = await query(
    `SELECT display_id AS "displayId", issue_date::text AS "issueDate", due_date::text AS "dueDate", price::float8 AS amount
     FROM billing_invoices WHERE tenant_id = $1 AND status = 'upcoming' ORDER BY issue_date LIMIT 1`,
    [tenantId],
  )
  const license = current[0]?.tierKind === 'enterprise' ? await licenseSummary({ query }, current[0].tierId) : null
  return {
    company,
    current: current[0] || null,
    license,
    scheduled: scheduled[0] || null,
    upcomingInvoice: upcoming[0] || null,
    pendingTierChange: await pendingTierChangeFor(tenantId),
    history,
  }
}

// ---- Invoices ---------------------------------------------------------------------------

const INVOICE_SELECT = `
  SELECT i.id, i.display_id AS "displayId", i.tenant_id AS "tenantId", tn.name AS "companyName", tn.display_id AS "companyRef",
         i.plan_name AS "planName", i.invoice_type AS "type", i.period_start::text AS "periodStart", i.period_end::text AS "periodEnd",
         i.issue_date::text AS "issueDate", i.due_date::text AS "dueDate", i.price::float8 AS amount, COALESCE(i.currency, 'PKR') AS currency,
         i.status, i.paid_at AS "paidAt", i.payment_method AS "paymentMethod", i.payment_reference AS "paymentReference",
         i.reason, i.items
  FROM billing_invoices i JOIN tenants tn ON tn.id = i.tenant_id
`

export async function listInvoices(filters = {}) {
  settleSoon()
  const page = Math.max(1, Number(filters.page) || 1)
  const limit = filters.all ? 1000 : 10
  const params = [filters.status || null, filters.type || null, filters.q?.trim() || null, filters.from || null, filters.to || null]
  const where = `
    WHERE i.display_id IS NOT NULL
      AND ($1::text IS NULL OR i.status = $1)
      AND ($2::text IS NULL OR i.invoice_type = $2)
      AND ($3::text IS NULL OR i.display_id ILIKE '%' || $3 || '%' OR tn.name ILIKE '%' || $3 || '%' OR tn.display_id ILIKE '%' || $3 || '%')
      AND ($4::date IS NULL OR i.issue_date >= $4::date)
      AND ($5::date IS NULL OR i.issue_date <= $5::date)`
  const { rows: [{ total }] } = await query(
    `SELECT count(*)::int AS total FROM billing_invoices i JOIN tenants tn ON tn.id = i.tenant_id ${where}`, params,
  )
  const { rows } = await query(
    `${INVOICE_SELECT} ${where} ORDER BY i.issue_date DESC, i.created_at DESC LIMIT $6 OFFSET $7`,
    [...params, limit, (page - 1) * limit],
  )
  return { items: rows, total, page, pageSize: limit }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Accepts the internal id (uuid) or the display id (for example TEM-BIL-00020). Anything else is a 404, never a 500.
export async function getInvoice(id) {
  settleSoon()
  const key = String(id || '')
  const { rows } = UUID_RE.test(key)
    ? await query(`${INVOICE_SELECT} WHERE i.id = $1`, [key])
    : await query(`${INVOICE_SELECT} WHERE i.display_id = $1`, [key])
  if (!rows[0]) throw httpError(404, 'Invoice not found.')
  const { rows: history } = await query(
    `SELECT action, old_value AS "oldValue", new_value AS "newValue", actor, created_at AS "createdAt"
     FROM billing_audit_log WHERE target_type = 'invoice' AND target_id = $1 ORDER BY created_at DESC`,
    [rows[0].id],
  )
  // Emails sent for this invoice, newest first. "sent" and "stubbed" are shown; a failed send says why.
  const { rows: emails } = await query(
    `SELECT template, status, recipient, error, COALESCE(sent_at, created_at) AS "sentAt"
     FROM billing_notifications WHERE invoice_id = $1 AND status <> 'pending' ORDER BY COALESCE(sent_at, created_at) DESC`,
    [rows[0].id],
  )
  // A licence invoice carries the whole payment schedule, so the PDF shows every milestone.
  const { rows: [owner] } = await query(`SELECT tier_id AS "tierId" FROM billing_license_milestones WHERE invoice_id = $1`, [rows[0].id])
  const licenseSchedule = owner ? await scheduleFor(owner.tierId) : null
  return { ...rows[0], history, emails, licenseSchedule }
}

async function scheduleFor(tierId) {
  const summary = await licenseSummary({ query }, tierId)
  const { rows: [tier] } = await query(`SELECT white_label AS "whiteLabel" FROM billing_tiers WHERE id = $1`, [tierId])
  return {
    name: summary.name, fee: summary.fee, issueDate: summary.issueDate,
    notes: tier?.whiteLabel?.environmentNotes || '',
    milestones: summary.milestones.map((m) => ({ seq: m.seq, name: m.name, amount: m.amount, sendOn: m.sendOn, dueDate: m.dueDate, status: m.status })),
  }
}

async function markPaidTx(id, input, actor) {
  const method = String(input.method || '')
  if (!PAYMENT_METHODS.includes(method)) throw httpError(422, 'Choose a payment method.')
  const paidDate = input.paidDate ? String(input.paidDate) : isoDate(new Date())
  if (paidDate > isoDate(new Date())) throw httpError(422, 'The paid date cannot be in the future.')
  return withTransaction(async (client) => {
    const inv = await lockInvoice(client, id)
    if (!['unpaid', 'overdue'].includes(inv.status)) throw httpError(409, 'Only an Unpaid or Overdue invoice can be marked as paid.')
    // The first milestone of a licence needs the signed contract and the signed NDA (Flow 8.3).
    const { rows: [firstOf] } = await client.query(
      `SELECT m.tier_id AS "tierId", m.tenant_id AS "tenantId" FROM billing_license_milestones m WHERE m.invoice_id = $1 AND m.seq = 1`,
      [id],
    )
    if (firstOf) {
      const signed = [['signed_contract', input.signedContract, 'signed contract'], ['signed_nda', input.signedNda, 'signed NDA']]
      for (const [kind, file, label] of signed) {
        if (file) {
          await storeLicenseFile(client, { tierId: firstOf.tierId, tenantId: firstOf.tenantId, kind, file: parseLicensePdf(file, label), actor })
        }
      }
      const missing = []
      for (const [kind, , label] of signed) {
        if (!(await licenseFileContent(client, firstOf.tierId, kind))) missing.push(label)
      }
      if (missing.length) {
        throw httpError(422, `Upload the ${missing.join(' and the ')} before marking the first milestone as paid.`)
      }
    }
    const reference = String(input.reference || '').trim() || null
    await client.query(
      `UPDATE billing_invoices SET status = 'paid', paid_at = $2::date, payment_method = $3, payment_reference = $4 WHERE id = $1`,
      [id, paidDate, method, reference],
    )
    await goLiveForInvoice(client, id, new Date())
    await queueNotice(client, { tenantId: inv.tenant_id, invoiceId: id, key: `paid:${id}`, template: 'paid', vars: { invoiceId: inv.display_id, amount: inv.price, paidDate } })
    await audit(client, actor, 'Invoice marked paid', 'invoice', id, inv.display_id, { status: inv.status }, { status: 'paid', method, paidDate, reference })
    const license = await nextMilestoneAfterPayment(client, id)
    if (license?.fullyPaid) {
      await audit(client, actor, 'Licence fully paid', 'tier', license.tierId, license.name, null, { fee: license.fee })
      await queueNotice(client, { tenantId: inv.tenant_id, key: `licence-paid:${license.tierId}`, template: 'licence_fully_paid', vars: { plan: license.name } })
    }
    return { id, status: 'paid', license }
  })
}

async function markUnpaidTx(id, input, actor) {
  const reason = String(input.reason || '').trim()
  if (!reason) throw httpError(422, 'Enter a reason.')
  return withTransaction(async (client) => {
    const inv = await lockInvoice(client, id)
    if (inv.status !== 'paid') throw httpError(409, 'Only a Paid invoice can be marked as unpaid.')
    const today = isoDate(new Date())
    const next = inv.due_text && inv.due_text < today ? 'overdue' : 'unpaid'
    await client.query(
      `UPDATE billing_invoices SET status = $2, paid_at = NULL, payment_method = NULL, payment_reference = NULL, reason = $3 WHERE id = $1`,
      [id, next, reason],
    )
    await audit(client, actor, 'Invoice marked unpaid', 'invoice', id, inv.display_id, { status: 'paid' }, { status: next, reason })
    return { id, status: next }
  })
}

async function cancelInvoiceTx(id, input, actor) {
  const reason = String(input.reason || '').trim()
  if (!reason) throw httpError(422, 'Enter a reason.')
  return withTransaction(async (client) => {
    const inv = await lockInvoice(client, id)
    if (inv.status === 'paid') throw httpError(409, 'A paid invoice cannot be cancelled.')
    if (inv.status === 'cancelled') throw httpError(409, 'This invoice is already cancelled.')
    await client.query(`UPDATE billing_invoices SET status = 'cancelled', reason = $2 WHERE id = $1`, [id, reason])
    // A cancelled milestone goes back to unissued. It does not count as paid, and the milestones must be rebalanced.
    await client.query(`UPDATE billing_license_milestones SET invoice_id = NULL, send_on = NULL, updated_at = now() WHERE invoice_id = $1`, [id])
    await queueNotice(client, { tenantId: inv.tenant_id, invoiceId: id, key: `cancelled:${id}`, template: 'cancelled', vars: { invoiceId: inv.display_id, amount: inv.price, reason } })
    await audit(client, actor, 'Invoice cancelled', 'invoice', id, inv.display_id, { status: inv.status }, { status: 'cancelled', reason })
    return { id, status: 'cancelled' }
  })
}

async function createManualInvoiceTx(input, actor) {
  const amount = Number(input.amount)
  if (!(amount > 0)) throw httpError(422, 'Enter an amount greater than 0.')
  const issue = String(input.issueDate || isoDate(new Date()))
  const due = String(input.dueDate || '')
  if (!due || due < issue) throw httpError(422, 'The due date must be on or after the issue date.')
  const description = String(input.description || 'Manual invoice').trim()
  return withTransaction(async (client) => {
    const company = await loadCompany(client, input.tenantId)
    const today = isoDate(new Date())
    const status = issue <= today ? 'unpaid' : 'upcoming'
    const { rows } = await client.query(
      `INSERT INTO billing_invoices (tenant_id, tracking_id, display_id, plan_name, invoice_type, price, source, status, issue_date, due_date, billed_at, items, currency)
       VALUES ($1, 'BIL-' || nextval('billing_invoice_seq')::text,
               'BIL-' || to_char(now(), 'YYYY') || '-' || lpad(nextval('billing_invoice_seq')::text, 4, '0'),
               'Manual', 'manual', $2, 'billing', $3, $4::date, $5::date, $4::date, $6::jsonb, 'PKR')
       RETURNING id, display_id AS "displayId"`,
      [company.id, amount, status, issue, due, JSON.stringify([{ description, amount }])],
    )
    if (status === 'unpaid') {
      await queueNotice(client, { tenantId: company.id, invoiceId: rows[0].id, key: `issued:${rows[0].id}`, template: 'issued', vars: { invoiceId: rows[0].displayId, plan: 'Manual', period: 'one-time', amount, dueDate: due } })
    }
    await audit(client, actor, 'Manual invoice created', 'invoice', rows[0].id, rows[0].displayId, null, { company: company.name, amount, status })
    return rows[0]
  })
}

async function lockInvoice(client, id) {
  const { rows } = await client.query(
    `SELECT *, to_char(due_date, 'YYYY-MM-DD') AS due_text FROM billing_invoices WHERE id = $1 FOR UPDATE`,
    [id],
  )
  if (!rows[0]) throw httpError(404, 'Invoice not found.')
  return rows[0]
}

// ---- Status job ------------------------------------------------------------------------
// Runs on reads and before billing actions (rules R2). Moves Upcoming→Unpaid on the issue date,
// Unpaid→Overdue after the due date, and starts scheduled plan changes that are due.
async function settleBillingTx(now = new Date()) {
  return withTransaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('billing:settle'))`)
    await settleTx(client, now)
  })
}

async function settleTx(client, now = new Date()) {
  const today = isoDate(now)
  // 1. Scheduled plan changes whose start has come.
  for (;;) {
    const { rows } = await client.query(
      `SELECT s.id, s.tenant_id AS "tenantId", s.tier_id AS "tierId", s.starts_at AS "startsAt"
       FROM billing_subscriptions s WHERE s.status = 'scheduled' AND s.starts_at <= $1
       ORDER BY s.starts_at LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [now],
    )
    if (!rows.length) break
    const s = rows[0]
    const { rows: [old] } = await client.query(`SELECT id, tier_id AS "tierId" FROM billing_subscriptions WHERE tenant_id = $1 AND status = 'active'`, [s.tenantId])
    const { rows: [flags] } = await client.query(`SELECT adjusts_period AS "adjusts" FROM billing_subscriptions WHERE id = $1`, [s.id])
    await client.query(`UPDATE billing_subscriptions SET status = 'ended', ends_at = $2 WHERE tenant_id = $1 AND status = 'active'`, [s.tenantId, s.startsAt])
    await client.query(`UPDATE billing_subscriptions SET status = 'active' WHERE id = $1`, [s.id])
    const tier = await loadTier(client, s.tierId)
    // A licence replaces the recurring plan: its Upcoming invoice is cancelled and no recurring invoices follow (Flow 8.2).
    if (tier.kind === 'enterprise' && old) {
      await client.query(`UPDATE billing_invoices SET status = 'cancelled', reason = 'Licence started' WHERE subscription_id = $1 AND status = 'upcoming'`, [old.id])
    }
    await refreshSnapshot(client, s.id, tier)
    let invoiceId = null
    if (flags?.adjusts && old) {
      const oldTier = await subscriptionTerms(client, old)
      invoiceId = (await adjustForChange(client, { oldSub: old, oldTier, newSub: { id: s.id, tenantId: s.tenantId }, newTier: tier, at: s.startsAt })).invoiceId
    } else {
      invoiceId = await startInvoices(client, { id: s.id, tenantId: s.tenantId }, tier, isoDate(s.startsAt), 'system')
    }
    await markLiveOrPending(client, { id: s.id, tenantId: s.tenantId }, invoiceId, s.startsAt)
  }
  // 1b. Tier edits whose effective date has come: each company takes the tier's current terms (Flow 6).
  const { rows: edits } = await client.query(
    `SELECT s.id, s.tenant_id AS "tenantId", s.tier_id AS "tierId" FROM billing_subscriptions s
     WHERE s.status = 'active' AND s.terms_effective_on IS NOT NULL AND s.terms_effective_on <= $1::date`,
    [today],
  )
  for (const e of edits) {
    const tier = await loadTier(client, e.tierId)
    const { limitsChanged } = await refreshSnapshot(client, e.id, tier)
    if (limitsChanged) {
      // The new limits are in force: blocks the plan now has room for are restored, and the 48-hour clock restarts.
      await liftSystemBlocks(client, e.tenantId)
      await resetOverLimitClock(client, e.tenantId, now)
    }
  }
  // 2. Upcoming invoices whose issue date has come become Unpaid, and the next period is created.
  const { rows: due } = await client.query(
    `SELECT i.id, i.subscription_id AS "subscriptionId", i.period_end::text AS "periodEnd", i.tenant_id AS "tenantId",
            i.display_id AS "displayId", i.plan_name AS plan, i.price::float8 AS amount, i.due_date::text AS "dueDate",
            i.period_start::text AS "periodStart"
     FROM billing_invoices i WHERE i.status = 'upcoming' AND i.issue_date <= $1::date`,
    [today],
  )
  for (const inv of due) {
    // Credit from a cheaper plan change is applied when the invoice is issued (D41).
    const { rows: [cr] } = await client.query(`SELECT credit::float8 AS credit FROM billing_subscriptions WHERE id = $1`, [inv.subscriptionId])
    if (cr?.credit > 0 && inv.amount > 0) {
      const r = applyCredit({ amount: inv.amount, credit: cr.credit })
      await client.query(
        `UPDATE billing_invoices SET price = $2, items = items || $3::jsonb WHERE id = $1`,
        [inv.id, r.due, JSON.stringify([{ description: 'Credit from plan change', amount: -r.used }])],
      )
      await client.query(`UPDATE billing_subscriptions SET credit = $2 WHERE id = $1`, [inv.subscriptionId, r.remaining])
      inv.amount = r.due
    }
    if (inv.amount > 0) {
      await client.query(`UPDATE billing_invoices SET status = 'unpaid' WHERE id = $1`, [inv.id])
      await queueNotice(client, {
        tenantId: inv.tenantId, invoiceId: inv.id, key: `issued:${inv.id}`, template: 'issued',
        vars: { invoiceId: inv.displayId, plan: inv.plan, period: `${inv.periodStart} to ${inv.periodEnd}`, amount: inv.amount, dueDate: inv.dueDate },
      })
    } else {
      // Nothing to collect (a free plan, or a tier edited to PKR 0): recorded as Paid automatically (Flow 6.6).
      await client.query(`UPDATE billing_invoices SET status = 'paid', paid_at = issue_date, payment_method = 'Other' WHERE id = $1`, [inv.id])
      await queueNotice(client, {
        tenantId: inv.tenantId, invoiceId: inv.id, key: `free:${inv.id}`, template: 'free_plan',
        vars: { invoiceId: inv.displayId, plan: inv.plan },
      })
    }
    const { rows: subs } = await client.query(
      `SELECT s.id, s.tenant_id AS "tenantId", s.tier_id AS "tierId" FROM billing_subscriptions s
       WHERE s.id = $1 AND s.status = 'active'`,
      [inv.subscriptionId],
    )
    if (!subs.length) continue
    const tier = await loadTier(client, subs[0].tierId)
    await createUpcoming(client, subs[0], tier, addDays(inv.periodEnd, 1))
  }
  // 2b. Enterprise milestones whose send date has come are invoiced (Flow 8.3).
  await issueScheduledMilestones(client, today)
  // 2c. A licence whose issue date has come with a milestone unpaid: the Company Admin is reminded once (Flow 8.4).
  const { rows: late } = await client.query(
    `SELECT t.id, t.tenant_id AS "tenantId", t.name FROM billing_tiers t
     WHERE t.kind = 'enterprise' AND t.license_issue_date <= $1::date
       AND EXISTS (SELECT 1 FROM billing_license_milestones m LEFT JOIN billing_invoices i ON i.id = m.invoice_id
                   WHERE m.tier_id = t.id AND COALESCE(i.status, '') <> 'paid')`,
    [today],
  )
  for (const l of late) {
    await queueNotice(client, { tenantId: l.tenantId, key: `licence-incomplete:${l.id}`, template: 'licence_incomplete', vars: { plan: l.name } })
  }
  // 3. Unpaid invoices past their due date become Overdue.
  await client.query(`UPDATE billing_invoices SET status = 'overdue' WHERE status = 'unpaid' AND due_date < $1::date`, [today])

  // 4. Reminders (spec 6.1): 7 and 1 days before due, due today, and overdue on day 1, 7 and 14 (3 in total).
  // Over-limit reminder, 24 hours before the 48-hour window ends (D27).
  const { rows: windows } = await client.query(
    `SELECT tenant_id AS "tenantId", min(first_seen_at) AS since FROM billing_over_limit GROUP BY tenant_id`,
  )
  // D30: after 48 hours over a limit, block the items beyond the plan (keeping the oldest).
  for (const w of windows) await enforceOverLimit(client, w.tenantId, now)
  for (const w of windows) {
    const since = new Date(w.since)
    const hoursOver = (now - since) / 3600000
    if (hoursOver >= OVER_LIMIT_HOURS - 24) {
      await queueNotice(client, {
        tenantId: w.tenantId, key: `overlimit-reminder:${w.tenantId}:${since.toISOString()}`, template: 'over_limit_reminder',
        vars: { hours: Math.max(0, Math.ceil(OVER_LIMIT_HOURS - hoursOver)) },
      })
    }
  }
  const { rows: open } = await client.query(
    `SELECT i.id, i.tenant_id AS "tenantId", i.display_id AS "displayId", i.plan_name AS plan, i.price::float8 AS amount,
            i.due_date::text AS "dueDate", i.status
     FROM billing_invoices i WHERE i.status IN ('unpaid', 'overdue') AND i.display_id IS NOT NULL AND i.due_date IS NOT NULL`,
  )
  for (const i of open) {
    const diff = daysBetween(today, i.dueDate)
    let key = null
    let template = null
    if (i.status === 'unpaid' && (diff === 7 || diff === 1)) { template = 'upcoming'; key = `upcoming:${i.id}:${diff}` }
    else if (i.status === 'unpaid' && diff === 0) { template = 'due_today'; key = `due:${i.id}` }
    else if (i.status === 'overdue' && [1, 7, 14].includes(-diff)) { template = 'overdue'; key = `overdue:${i.id}:${-diff}` }
    if (key) {
      await queueNotice(client, {
        tenantId: i.tenantId, invoiceId: i.id, key, template,
        vars: { invoiceId: i.displayId, plan: i.plan, amount: i.amount, dueDate: i.dueDate },
      })
    }
  }
}

// ---- Settings and audit ----------------------------------------------------------------

export async function getSettings() {
  const { rows } = await query(
    `SELECT currency, payment_term_days AS "paymentTermDays", support_email AS "supportEmail", support_phone AS "supportPhone"
     FROM billing_settings WHERE id = 1`,
  )
  // A missing settings row must not break invoices or the PDF: fall back to the defaults.
  return rows[0] || { currency: 'PKR', paymentTermDays: TERM_DEFAULT, supportEmail: '', supportPhone: '' }
}

export async function updateSettings(input, actor) {
  const old = await getSettings()
  const days = input.paymentTermDays === undefined ? old.paymentTermDays : Number(input.paymentTermDays)
  if (!Number.isInteger(days) || days < 0 || days > 90) throw httpError(422, 'Payment term must be a whole number of days from 0 to 90.')
  const email = input.supportEmail === undefined ? old.supportEmail : String(input.supportEmail).trim()
  const phone = input.supportPhone === undefined ? old.supportPhone : String(input.supportPhone).trim()
  if (email && !/^\S+@\S+\.\S+$/.test(email)) throw httpError(422, 'Enter a valid support email.')
  return withTransaction(async (client) => {
    await client.query(
      `UPDATE billing_settings SET payment_term_days = $1, support_email = $2, support_phone = $3, updated_at = now() WHERE id = 1`,
      [days, email, phone],
    )
    const next = { ...old, paymentTermDays: days, supportEmail: email, supportPhone: phone }
    await audit(client, actor, 'Billing settings changed', 'settings', '1', 'Billing settings', old, next)
    return next
  })
}

export async function listAudit({ page = 1 } = {}) {
  const limit = 50
  const offset = (Math.max(1, Number(page)) - 1) * limit
  const { rows } = await query(
    `SELECT id, actor, action, target_type AS "targetType", target_id AS "targetId", target_label AS "targetLabel",
            old_value AS "oldValue", new_value AS "newValue", created_at AS "createdAt"
     FROM billing_audit_log ORDER BY created_at DESC LIMIT $1 OFFSET $2`,
    [limit, offset],
  )
  return rows
}

export async function audit(client, actor, action, targetType, targetId, targetLabel, oldValue, newValue) {
  await client.query(
    `INSERT INTO billing_audit_log (actor, action, target_type, target_id, target_label, old_value, new_value)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)`,
    [actor || 'system', action, targetType, targetId ? String(targetId) : null, targetLabel || '', oldValue == null ? null : JSON.stringify(oldValue), newValue == null ? null : JSON.stringify(newValue)],
  )
}

// Each exported operation sends its queued emails after the database change has committed.
const withEmails = (fn) => async (...args) => {
  const result = await fn(...args)
  await dispatchPending()
  return result
}
export const updateTier = withEmails(updateTierTx)
export const assignPlan = withEmails(assignPlanTx)
export const createCustomTier = withEmails(createCustomTierTx)
export const createEnterpriseLicense = withEmails(createEnterpriseLicenseTx)
// Used by Add Company: the licence is saved in the same transaction as the company (its emails go out after commit).
export function createEnterpriseLicenseIn(client, tenantId, input, actor) {
  return createEnterpriseLicenseTx(tenantId, input, actor, client)
}

// Flow 8.6: a live licence is edited here. Name, branding, notes, delivery type and limits change at once and are logged.
// A fee change never touches an issued invoice: the unissued milestones are rebalanced to the new fee (E16).
// The last unissued milestone is the remainder. Milestone notes can be changed on any milestone.
async function updateLicenseTx(tierId, input = {}, actor) {
  const result = await withTransaction(async (client) => {
    const { rows: [tier] } = await client.query(
      `SELECT id, tenant_id AS "tenantId", name, price::float8 AS price, description, white_label AS "whiteLabel", limits,
              delivery_type AS "deliveryType"
       FROM billing_tiers WHERE id = $1 AND kind = 'enterprise' FOR UPDATE`,
      [tierId],
    )
    if (!tier) throw httpError(404, 'Licence not found.')
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('billing:' || $1))`, [tier.tenantId])
    const company = await loadCompany(client, tier.tenantId)

    const licenseName = input.licenseName !== undefined ? String(input.licenseName || '').trim() : tier.name
    if (!licenseName) throw httpError(422, 'Enter a license name.')
    const wl = { ...(tier.whiteLabel || {}) }
    for (const key of ['productName', 'domain', 'brandColour', 'environmentNotes', 'logoUrl']) {
      if (input[key] !== undefined) wl[key] = typeof input[key] === 'string' ? input[key].trim() : input[key]
    }
    if (!String(wl.productName || '').trim()) throw httpError(422, 'Enter the white-label product name.')
    const deliveryType = input.deliveryType !== undefined
      ? (['hosting', 'source_code'].includes(input.deliveryType) ? input.deliveryType : null)
      : tier.deliveryType
    const limits = input.limits ? normalizeLimits(input.limits) : tier.limits

    const { rows: milestones } = await client.query(
      `SELECT id, seq, name, amount::float8 AS amount, invoice_id AS "invoiceId" FROM billing_license_milestones
       WHERE tier_id = $1 ORDER BY seq FOR UPDATE`,
      [tierId],
    )
    const fee = input.fee !== undefined ? Number(input.fee) : tier.price
    if (!(fee > 0)) throw httpError(422, 'Enter a fee greater than 0.')
    const amounts = new Map(milestones.map((m) => [m.id, m.amount]))
    if (fee !== tier.price || Array.isArray(input.amounts)) {
      const unissued = milestones.filter((m) => !m.invoiceId)
      const issuedPaisa = milestones.filter((m) => m.invoiceId).reduce((sum, m) => sum + toPaisa(m.amount), 0)
      if (!unissued.length) throw httpError(422, 'Every milestone is already issued, so the fee cannot change.')
      const remaining = toPaisa(fee) - issuedPaisa
      if (remaining <= 0) {
        throw httpError(422, `The issued milestones already total ${(issuedPaisa / 100).toLocaleString('en-US')}. The fee must be more than that.`)
      }
      const given = new Map((Array.isArray(input.amounts) ? input.amounts : []).map((a) => [String(a.id), Number(a.amount)]))
      let others = 0
      for (const m of unissued.slice(0, -1)) {
        const a = given.has(m.id) ? given.get(m.id) : m.amount
        if (!(a > 0) || Math.abs(toPaisa(a) - a * 100) > 1e-6) throw httpError(422, `Enter a price above 0 for ${m.name}, with at most 2 decimals.`)
        amounts.set(m.id, a)
        others += toPaisa(a)
      }
      const last = unissued[unissued.length - 1]
      const lastPaisa = remaining - others
      if (lastPaisa <= 0) throw httpError(422, `The other milestones leave nothing for ${last.name}. Lower their prices.`)
      amounts.set(last.id, lastPaisa / 100)
    }
    for (const m of milestones) {
      if (amounts.get(m.id) !== m.amount) {
        await client.query(`UPDATE billing_license_milestones SET amount = $2, updated_at = now() WHERE id = $1`, [m.id, amounts.get(m.id)])
      }
    }
    if (Array.isArray(input.notes)) {
      const ids = new Set(milestones.map((m) => m.id))
      for (const n of input.notes) {
        if (ids.has(String(n.id))) {
          await client.query(`UPDATE billing_license_milestones SET note = $2, updated_at = now() WHERE id = $1`, [n.id, String(n.note || '').trim() || null])
        }
      }
    }
    await client.query(
      `UPDATE billing_tiers SET name = $2, description = $3, price = $4, limits = $5, white_label = $6, delivery_type = $7 WHERE id = $1`,
      [tierId, licenseName, wl.environmentNotes || '', fee, limits, wl, deliveryType],
    )
    // The company's plan card reads the snapshot of the licence in force, so it follows the edit. Issued invoices keep their amounts.
    await client.query(
      `UPDATE billing_subscriptions SET tier_name = $2, price_snapshot = $3, limits_snapshot = $4
       WHERE tier_id = $1 AND status IN ('active', 'scheduled')`,
      [tierId, licenseName, fee, limits],
    )
    await audit(client, actor, 'Licence edited', 'tier', tierId, `${licenseName} (${company.name})`,
      { name: tier.name, fee: tier.price, limits: tier.limits, deliveryType: tier.deliveryType },
      { name: licenseName, fee, limits, deliveryType, productName: wl.productName })
    return tierId
  })
  return licenseSummary({ query }, result)
}
export const updateLicense = updateLicenseTx
export const scheduleMilestone = withEmails(scheduleMilestoneTx)
export const markPaid = withEmails(markPaidTx)
export const markUnpaid = withEmails(markUnpaidTx)
export const cancelInvoice = withEmails(cancelInvoiceTx)
export const createManualInvoice = withEmails(createManualInvoiceTx)
export const settleBilling = withEmails(settleBillingTx)

// Reads do not wait for the settle pass: it covers every company and holds a global lock, so awaiting it
// on each list read made the Super Admin pages wait. It runs in the background at most once a minute.
// The 5-minute job runs it too, so the stored state stays current.
const SETTLE_EVERY_MS = 60 * 1000
let lastSettleStarted = 0
export function settleSoon() {
  // Not during `node --test` runs: each test controls its own companies, and a background pass could write
  // notices for a company that the test has already removed.
  if (process.env.NODE_TEST_CONTEXT) return
  if (Date.now() - lastSettleStarted < SETTLE_EVERY_MS) return
  lastSettleStarted = Date.now()
  settleBilling().catch((err) => console.error('[billing] background settle failed:', err.message))
}

// Starts the status and reminder job: once at boot, then hourly. Reads also run it, so it stays current.
// Cancels a scheduled plan change before it takes effect (D35). The current plan continues.
export async function cancelScheduled(tenantId, actor) {
  return withTransaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('billing:' || $1))`, [tenantId])
    const company = await loadCompany(client, tenantId)
    const scheduled = await currentSubscription(client, tenantId, 'scheduled')
    if (!scheduled) throw httpError(409, 'There is no scheduled plan change to cancel.')
    const current = await currentSubscription(client, tenantId)
    await client.query(`DELETE FROM billing_invoices WHERE subscription_id = $1 AND status = 'upcoming'`, [scheduled.id])
    await client.query(`DELETE FROM billing_subscriptions WHERE id = $1`, [scheduled.id])
    if (current) {
      // The upcoming invoice of the current plan was cancelled when the change was scheduled; restore it.
      await client.query(
        `UPDATE billing_invoices SET status = 'upcoming', reason = NULL
         WHERE subscription_id = $1 AND status = 'cancelled' AND reason = 'Plan changed' AND issue_date >= $2::date`,
        [current.id, isoDate(new Date())],
      )
    }
    await audit(client, actor, 'Scheduled plan change cancelled', 'company', tenantId, company.name,
      { tier: scheduled.tierName }, { tier: current?.tierName || null })
    return { cancelled: true, currentPlan: current?.tierName || null }
  })
}

// Settles billing every 5 minutes, so timed plan changes apply close to their chosen time (D36).
export function startBillingJob(intervalMs = 5 * 60 * 1000) {
  const run = () => settleBilling().catch((err) => console.error("[billing] status job failed:", err.message))
  run()
  return setInterval(run, intervalMs)
}

// Plan per company, with live usage, for the B2B Accounts and Subscription screens.
export async function listAssignments() {
  settleSoon()
  const { rows } = await query(
    `SELECT s.id, s.tenant_id AS "tenantId", s.tier_id AS "tierId", s.tier_name AS "tierName", s.tier_kind AS "tierKind",
            s.status, s.starts_at AS "startsAt", s.ends_at AS "endsAt", s.changed_by AS "changedBy"
     FROM billing_subscriptions s
     ORDER BY s.starts_at DESC`,
  )
  const { usageForMany } = await import('./billing.usage.js')
  const byTenant = {}
  for (const r of rows) {
    if (!byTenant[r.tenantId]) byTenant[r.tenantId] = { active: null, scheduled: null, history: [] }
    const slot = byTenant[r.tenantId]
    if (r.status === 'active') slot.active = r
    if (r.status === 'scheduled') slot.scheduled = r
    slot.history.push(r)
  }
  // Usage, pending changes and next billing dates for every company in one query each (no per-company queries).
  const tenantIds = Object.keys(byTenant)
  const activeIds = tenantIds.filter((id) => byTenant[id].active)
  const [usageOf, pendingOf, { rows: next }] = await Promise.all([
    usageForMany(activeIds),
    pendingTierChangesFor(tenantIds),
    query(
      `SELECT i.tenant_id AS "tenantId", min(i.issue_date)::text AS "nextDate" FROM billing_invoices i
       WHERE i.status = 'upcoming' GROUP BY i.tenant_id`,
    ),
  ])
  const out = {}
  for (const tenantId of tenantIds) {
    const slot = byTenant[tenantId]
    out[tenantId] = {
      tierId: slot.active?.tierId || null,
      startedAt: slot.active ? isoDate(slot.active.startsAt) : null,
      nextBillingDate: null,
      pending: slot.scheduled ? { tierId: slot.scheduled.tierId, effectiveOn: isoDate(slot.scheduled.startsAt) } : null,
      pendingTierChange: pendingOf[tenantId] || null,
      usage: slot.active ? usageOf[tenantId] : {},
      history: slot.history.map((h) => ({
        at: String(h.startsAt).slice(0, 16).replace('T', ' '), by: h.changedBy || 'System', from: '', to: h.tierName,
        tierId: h.tierId, effectiveOn: isoDate(h.startsAt), status: h.status,
      })),
    }
  }
  for (const n of next) if (out[n.tenantId]) out[n.tenantId].nextBillingDate = n.nextDate
  return out
}

// Manual reminder (spec 5.4): sends the email for the invoice's current state now.
async function sendReminderTx(id, actor) {
  return withTransaction(async (client) => {
    const inv = await lockInvoice(client, id)
    if (!['unpaid', 'overdue'].includes(inv.status)) throw httpError(409, 'A reminder can only be sent for an Unpaid or Overdue invoice.')
    await queueNotice(client, {
      tenantId: inv.tenant_id, invoiceId: id, key: `manual:${id}:${Date.now()}`,
      template: inv.status === 'overdue' ? 'overdue' : 'upcoming',
      vars: { invoiceId: inv.display_id, plan: inv.plan_name, amount: inv.price, dueDate: inv.due_date ? String(inv.due_date).slice(0, 10) : '' },
    })
    await audit(client, actor, 'Reminder sent', 'invoice', id, inv.display_id, null, { status: inv.status })
    return { queued: true }
  })
}
export const sendReminder = withEmails(sendReminderTx)

// Review before a tier edit is saved: how many companies are on the tier and how many of them are already
// above the new limits (a lowered limit). Nothing is changed.
export async function tierEditImpact(id, input = {}) {
  const db = { query: (sql, params) => query(sql, params) }
  const tier = await loadTier(db, id)
  if (!tier) throw httpError(404, 'Tier not found.')
  if (tier.kind === 'enterprise') throw httpError(409, 'An enterprise license is changed from its license record, not as a tier.')
  const limits = input.limits ? normalizeLimits(input.limits) : tier.limits
  const { rows: subs } = await query(
    `SELECT s.tenant_id AS "tenantId" FROM billing_subscriptions s WHERE s.tier_id = $1 AND s.status = 'active'`,
    [id],
  )
  let overLimit = 0
  for (const sub of subs) {
    if (overKeys({ limits }, await usageFor(sub.tenantId)).length) overLimit += 1
  }
  const change = describeTermsChange(
    { price: tier.price, billingCycle: tier.billingCycle, limits: tier.limits },
    { price: input.price ?? tier.price, billingCycle: input.billingCycle ?? tier.billingCycle, limits },
  )
  return { companies: subs.length, overLimit, changed: change.changed, label: change.label, lines: change.lines, kind: change.kind }
}
