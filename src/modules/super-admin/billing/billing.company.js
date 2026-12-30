// Company Admin view of billing (spec 7). Read-only. Every query is scoped to the caller's tenant.
import { query } from '../../../config/db.js'
import { activeLimits, usageFor, limitView, USAGE_LABELS, overLimitState } from './billing.usage.js'
import { settleBilling, pendingTierChangeFor, licenseSummary } from './billing.service.js'

const PLAN_KIND_LABEL = { standard: 'Standard', custom: 'Custom', enterprise: 'Enterprise License' }

export async function companyOverview(tenantId) {
  await settleBilling()
  const plan = await activeLimits(tenantId)
  const usage = await usageFor(tenantId)
  const { rows: [settings] } = await query(
    `SELECT currency, support_email AS "supportEmail", support_phone AS "supportPhone" FROM billing_settings WHERE id = 1`,
  )
  const { rows: [current] } = await query(
    `SELECT s.starts_at AS "startedAt", s.tier_kind AS "kind", t.name, s.price_snapshot::float8 AS price,
            s.billing_cycle_snapshot AS "billingCycle", s.limits_snapshot AS limits,
            (s.activation_invoice_id IS NOT NULL) AS "pendingPayment", s.tier_id AS "tierId", t.white_label AS "whiteLabel",
            (SELECT name FROM tenants WHERE id = $1) AS "companyName"
     FROM billing_subscriptions s JOIN billing_tiers t ON t.id = s.tier_id
     WHERE s.tenant_id = $1 AND s.status = 'active'`,
    [tenantId],
  )
  // Enterprise licence (Flow 8): the badge, the milestone schedule and the payment progress. One-time, so no next billing date.
  const licence = current?.kind === 'enterprise' ? await licenceView(current.tierId, current.companyName) : null
  const { rows: [scheduled] } = await query(
    `SELECT tier_name AS name, starts_at AS "startsAt" FROM billing_subscriptions WHERE tenant_id = $1 AND status = 'scheduled'`,
    [tenantId],
  )
  const { rows: [next] } = await query(
    `SELECT display_id AS "displayId", plan_name AS "planName", period_start::text AS "periodStart", period_end::text AS "periodEnd",
            issue_date::text AS "issueDate", due_date::text AS "dueDate", price::float8 AS amount, COALESCE(currency, 'PKR') AS currency
     FROM billing_invoices WHERE tenant_id = $1 AND status = 'upcoming' ORDER BY issue_date LIMIT 1`,
    [tenantId],
  )
  const { rows: [open] } = await query(
    `SELECT count(*) FILTER (WHERE status = 'overdue')::int AS overdue,
            count(*) FILTER (WHERE status = 'unpaid' AND due_date <= (CURRENT_DATE + 7))::int AS dueSoon,
            min(due_date) FILTER (WHERE status = 'unpaid' AND due_date <= (CURRENT_DATE + 7))::text AS nextDue
     FROM billing_invoices WHERE tenant_id = $1 AND display_id IS NOT NULL`,
    [tenantId],
  )
  const usageRows = plan
    ? Object.entries(plan.limits).map(([key, stored]) => ({
      key, label: USAGE_LABELS[key], used: usage[key] ?? 0, limit: limitView(stored),
    }))
    : []
  const banners = []
  const over = await overLimitState(tenantId)
  if (over.blocked) banners.push({ tone: 'red', text: 'Your company is over its plan limit for more than 48 hours. New items are blocked until you are back within limits.' })
  else if (over.keys.length) banners.push({ tone: 'amber', text: `Your company is over its plan limit (${over.keys.map((k) => k.label).join(', ')}). Remove items within ${over.hoursLeft} hours to avoid a block.` })
  // Flow 6: advance notice of a tier edit that takes effect at the next billing cycle.
  const pending = await pendingTierChangeFor(tenantId)
  if (pending) {
    const date = pending.effectiveOn
    const over = pending.limitsDown ? ' Your usage is above some of the new limits: you will have 48 hours from that date to bring it within them.' : ''
    banners.push({
      tone: 'amber',
      text: pending.good
        ? `Good news! Your ${pending.plan} plan now includes more from ${date}. ${pending.lines}`
        : `Your ${pending.plan} plan changes on ${date}. ${pending.lines}${over}`,
    })
  }
  // D5: a plan change scheduled for a later date (Change Plan, or a chosen time) has its own banner.
  if (scheduled) {
    banners.push({ tone: 'amber', text: `Your plan changes to ${scheduled.name} on ${new Date(scheduled.startsAt).toISOString().slice(0, 10)}.` })
  }
  if (open.overdue > 0) banners.push({ tone: 'red', text: 'You have an overdue invoice.' })
  if (licence?.incompleteAtIssueDate) {
    banners.push({ tone: 'amber', text: 'Payment is incomplete at the licence issue date. Please clear the outstanding milestones. Nothing has been blocked.' })
  }
  if (open.dueSoon > 0) banners.push({ tone: 'amber', text: `Invoice due in ${daysUntil(open.nextDue)} days.` })
  for (const row of usageRows) {
    if (row.limit && !row.limit.unlimited && row.used >= row.limit.value) {
      banners.push({ tone: 'amber', text: `You have used 100% of ${row.label}.` })
    }
  }
  return {
    plan: current ? {
      name: current.name,
      type: PLAN_KIND_LABEL[current.kind] || 'Standard',
      price: current.price,
      billingCycle: current.billingCycle,
      startedAt: current.startedAt,
      nextBillingDate: next?.issueDate || null,
      // Not in force until its invoice is paid; the previous plan's limits apply until then.
      pendingPayment: Boolean(current.pendingPayment),
      license: licence,
    } : null,
    scheduled: scheduled || null,
    nextInvoice: next || null,
    usage: usageRows,
    banners,
    support: { email: settings.supportEmail, phone: settings.supportPhone },
    currency: settings.currency,
  }
}

// The licence badge and progress for the company's own licence. Only this company's licence is read.
async function licenceView(tierId, companyName) {
  const summary = await licenseSummary({ query }, tierId)
  if (!summary) return null
  const { rows: [t] } = await query(`SELECT white_label AS "whiteLabel" FROM billing_tiers WHERE id = $1`, [tierId])
  const files = summary.files
  return {
    licenceId: summary.licenceId,
    name: summary.name,
    companyName,
    issueDate: summary.issueDate,
    deliveryType: summary.deliveryType,
    productName: t?.whiteLabel?.productName || null,
    logoUrl: t?.whiteLabel?.logoUrl || null,
    fee: summary.fee,
    paidCount: summary.paidCount,
    total: summary.total,
    fullyPaid: summary.fullyPaid,
    incompleteAtIssueDate: summary.incompleteAtIssueDate,
    milestones: summary.milestones.map((m) => ({
      seq: m.seq, name: m.name, amount: m.amount, status: m.status, sendOn: m.sendOn, dueDate: m.dueDate, invoiceDisplayId: m.invoiceDisplayId || null,
    })),
    files: {
      contract: Boolean(files.contract), nda: Boolean(files.nda),
      signedContract: Boolean(files.signedContract), signedNda: Boolean(files.signedNda),
    },
  }
}

function daysUntil(dateStr) {
  if (!dateStr) return 0
  return Math.max(0, Math.round((Date.parse(`${dateStr}T00:00:00Z`) - Date.now()) / 86400000))
}

export async function companyInvoices(tenantId, { status, page = 1 } = {}) {
  await settleBilling()
  const limit = 10
  const offset = (Math.max(1, Number(page)) - 1) * limit
  // status=history: every invoice except the upcoming one (the Upcoming card shows that one).
  const history = status === 'history'
  const params = [tenantId, history ? null : (status || null), history]
  const where = `WHERE i.tenant_id = $1 AND i.display_id IS NOT NULL AND ($2::text IS NULL OR i.status = $2)
    AND (NOT $3::boolean OR i.status <> 'upcoming')`
  const { rows: [{ total }] } = await query(`SELECT count(*)::int AS total FROM billing_invoices i ${where}`, params)
  const { rows } = await query(
    `SELECT i.id, i.display_id AS "displayId", i.plan_name AS "planName", i.invoice_type AS "type",
            i.period_start::text AS "periodStart", i.period_end::text AS "periodEnd",
            i.issue_date::text AS "issueDate", i.due_date::text AS "dueDate", i.price::float8 AS amount,
            COALESCE(i.currency, 'PKR') AS currency, i.status
     FROM billing_invoices i ${where}
     ORDER BY (i.status = 'upcoming') DESC, i.issue_date DESC, i.created_at DESC
     LIMIT $4 OFFSET $5`,
    [...params, limit, offset],
  )
  return { items: rows, total, page: Math.max(1, Number(page)), pageSize: limit }
}

export async function companyInvoice(tenantId, id) {
  await settleBilling()
  const { rows } = await query(
    `SELECT i.id, i.display_id AS "displayId", tn.name AS "companyName", i.plan_name AS "planName", i.invoice_type AS "type",
            i.period_start::text AS "periodStart", i.period_end::text AS "periodEnd",
            i.issue_date::text AS "issueDate", i.due_date::text AS "dueDate", i.price::float8 AS amount,
            COALESCE(i.currency, 'PKR') AS currency, i.status, i.paid_at AS "paidAt",
            i.payment_method AS "paymentMethod", i.payment_reference AS "paymentReference", i.reason, i.items
     FROM billing_invoices i JOIN tenants tn ON tn.id = i.tenant_id WHERE i.id = $1 AND i.tenant_id = $2 AND i.display_id IS NOT NULL`,
    [id, tenantId],
  )
  if (!rows[0]) return null
  const { rows: [settings] } = await query(
    `SELECT support_email AS "supportEmail", support_phone AS "supportPhone" FROM billing_settings WHERE id = 1`,
  )
  return { ...rows[0], support: settings }
}
