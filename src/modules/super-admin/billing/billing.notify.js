// Billing email outbox (spec 6). Changes queue a row; dispatchPending() sends it after the transaction.
import { query } from '../../../config/db.js'
import { sendBillingEmail } from '../../../mail/mail.service.js'
import { licenseFileContent } from './billing.files.js'
import { invoicePdf } from './billing.pdf.js'

// A licence's first milestone invoice goes out with the invoice PDF and the contract PDF (Flow 8.1).
// Other milestone invoices go out with the invoice PDF only.
async function attachmentsFor(invoiceId) {
  if (!invoiceId) return []
  const { rows: [m] } = await query(
    `SELECT m.seq, m.tier_id AS "tierId" FROM billing_license_milestones m WHERE m.invoice_id = $1`,
    [invoiceId],
  )
  if (!m) return []
  const { getInvoice, getSettings } = await import('./billing.service.js')
  const inv = await getInvoice(invoiceId)
  const settings = await getSettings()
  const pdf = await invoicePdf({ ...inv, support: { supportEmail: settings.supportEmail, supportPhone: settings.supportPhone } })
  const files = [{ filename: `${inv.displayId}.pdf`, content: pdf, contentType: 'application/pdf' }]
  if (m.seq === 1) {
    // The contract and the NDA go out with the first invoice (Flow 8.1).
    for (const kind of ['contract', 'nda']) {
    const contract = await licenseFileContent({ query }, m.tierId, kind)
    if (contract) files.push({ filename: contract.fileName, content: contract.content, contentType: 'application/pdf' })
    }
  }
  return files
}

const money = (n) => `PKR ${Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 })}`

// Spec 6.2 wording. "cancelled" and "plan changed" wording is ours, flagged in rules.md (R31).
const TEMPLATES = {
  issued: (v) => ({
    subject: `Your Flux One invoice ${v.invoiceId}`,
    text: `Hello ${v.name}, your invoice ${v.invoiceId} for ${v.plan} (${v.period}) of ${money(v.amount)} has been issued. It is due on ${v.dueDate}. You can view it under Invoices in your account. For payment details, contact ${v.supportEmail} or ${v.supportPhone}.`,
  }),
  upcoming: (v) => ({
    subject: `Invoice ${v.invoiceId} is due on ${v.dueDate}`,
    text: `Hello ${v.name}, this is a reminder that invoice ${v.invoiceId} of ${money(v.amount)} is due on ${v.dueDate}.`,
  }),
  due_today: (v) => ({
    subject: `Invoice ${v.invoiceId} is due today`,
    text: `Hello ${v.name}, invoice ${v.invoiceId} of ${money(v.amount)} is due today, ${v.dueDate}.`,
  }),
  overdue: (v) => ({
    subject: `Invoice ${v.invoiceId} is overdue`,
    text: `Hello ${v.name}, invoice ${v.invoiceId} of ${money(v.amount)} was due on ${v.dueDate} and has not been received. Please contact ${v.supportEmail} or ${v.supportPhone}.`,
  }),
  paid: (v) => ({
    subject: `Payment received for invoice ${v.invoiceId}`,
    text: `Hello ${v.name}, we have received your payment of ${money(v.amount)} for invoice ${v.invoiceId} on ${v.paidDate}. Thank you.`,
  }),
  cancelled: (v) => ({
    subject: `Invoice ${v.invoiceId} has been cancelled`,
    text: `Hello ${v.name}, invoice ${v.invoiceId} of ${money(v.amount)} has been cancelled. Reason: ${v.reason}.`,
  }),
  // Flow 8.4: the licence issue date has come with milestones still unpaid. Sent once per licence. Nothing is blocked.
  licence_incomplete: (v) => ({
    subject: `Payment for ${v.plan} is incomplete`,
    text: `Hello ${v.name}, the licence issue date for ${v.plan} has been reached, and not all of its milestone payments have been received. Please clear the outstanding milestones. Your access is not affected by this reminder. For questions, contact ${v.supportEmail} or ${v.supportPhone}.`,
  }),
  // Flow 8.3: the last milestone has been paid.
  licence_fully_paid: (v) => ({
    subject: `${v.plan} is fully paid`,
    text: `Hello ${v.name}, all milestone payments for ${v.plan} have been received. Thank you. For questions, contact ${v.supportEmail} or ${v.supportPhone}.`,
  }),
  plan_changed: (v) => ({
    subject: `Your plan has been changed to ${v.plan}`,
    text: `Hello ${v.name}, your plan has been changed to ${v.plan}, effective ${v.effectiveOn}. ${v.detail || ''} For questions, contact ${v.supportEmail} or ${v.supportPhone}.`,
  }),
  // Flow 6: a tier edit reaches the company at its next billing cycle (v.effectiveOn).
  tier_changed: (v) => ({
    subject: v.good ? `Good news! Your ${v.plan} plan now includes more` : `Your ${v.plan} plan is changing on ${v.effectiveOn}`,
    text: `Hello ${v.name}, your ${v.plan} plan is changing from ${v.effectiveOn}. ${v.lines} Until then your current plan and prices apply. ${v.overNote || ''} For questions, contact ${v.supportEmail} or ${v.supportPhone}.`,
  }),
  over_limit_started: (v) => ({
    subject: 'Your company is over its plan limit',
    text: `Hello ${v.name}, the number of ${v.item} is over the limit of your plan ${v.plan}. You have ${v.hours} hours to reduce it. New items cannot be added after that. Contact ${v.supportEmail} or ${v.supportPhone} for help.`,
  }),
  over_limit_reminder: (v) => ({
    subject: 'Reminder: your company is still over its plan limit',
    text: `Hello ${v.name}, your company is still over its plan limit. About ${v.hours} hours are left before new items are blocked. Reduce the items or contact ${v.supportEmail} or ${v.supportPhone}.`,
  }),
  free_plan: (v) => ({
    subject: `Your Flux One plan ${v.plan} is free`,
    text: `Hello ${v.name}, your plan ${v.plan} is free. No payment is needed. Invoice ${v.invoiceId} of PKR 0 is recorded as Paid. For questions, contact ${v.supportEmail} or ${v.supportPhone}.`,
  }),
  usage_warning: (v) => ({
    subject: `You have used ${v.percent}% of your ${v.item} limit`,
    text: `Hello ${v.name}, your company has used ${v.used} of ${v.limit} ${v.item} on the ${v.plan} plan. To upgrade, contact ${v.supportEmail} or ${v.supportPhone}.`,
  }),
}

// Queue a notice inside the caller's transaction. Same dedupe key twice does nothing.
export async function queueNotice(client, { tenantId, invoiceId = null, key, template, vars = {} }) {
  await client.query(
    `INSERT INTO billing_notifications (tenant_id, invoice_id, template, vars, dedupe_key)
     VALUES ($1, $2, $3, $4::jsonb, $5) ON CONFLICT (dedupe_key) DO NOTHING`,
    [tenantId, invoiceId, template, JSON.stringify(vars), key],
  )
}

async function recipientFor(tenantId) {
  const { rows } = await query(
    `SELECT u.email FROM users u JOIN roles r ON r.id = u.role_id
     WHERE u.tenant_id = $1 AND r.slug = 'b2b_admin' AND u.is_active = true AND u.email IS NOT NULL
     ORDER BY u.created_at LIMIT 1`,
    [tenantId],
  )
  return rows[0]?.email || null
}

async function nameFor(tenantId) {
  const { rows } = await query(`SELECT name FROM tenants WHERE id = $1`, [tenantId])
  return rows[0]?.name || 'there'
}

// Sends pending rows. Called after each billing operation commits. Failures are recorded, not thrown.
export async function dispatchPending(limit = 50) {
  const { rows } = await query(
    `SELECT n.id, n.tenant_id AS "tenantId", n.template, n.vars, n.invoice_id AS "invoiceId" FROM billing_notifications n
     WHERE n.status = 'pending' ORDER BY n.created_at LIMIT $1`,
    [limit],
  )
  const { rows: [settings] } = await query(`SELECT support_email AS "supportEmail", support_phone AS "supportPhone" FROM billing_settings WHERE id = 1`)
  for (const row of rows) {
    const to = await recipientFor(row.tenantId)
    if (!to) {
      await query(`UPDATE billing_notifications SET status = 'no_recipient', sent_at = now() WHERE id = $1`, [row.id])
      continue
    }
    const render = TEMPLATES[row.template]
    if (!render) {
      await query(`UPDATE billing_notifications SET status = 'failed', error = 'unknown template' WHERE id = $1`, [row.id])
      continue
    }
    const vars = { name: await nameFor(row.tenantId), supportEmail: settings.supportEmail || 'support', supportPhone: settings.supportPhone || '', ...row.vars }
    const { subject, text } = render(vars)
    let attachments = []
    try {
      attachments = row.template === 'issued' ? await attachmentsFor(row.invoiceId) : []
    } catch (err) {
      await query(`UPDATE billing_notifications SET status = 'failed', error = $2 WHERE id = $1`, [row.id, `attachments: ${err.message}`])
      continue
    }
    const result = await sendBillingEmail({ to, subject, text, attachments })
    const status = result?.error ? 'failed' : result?.stubbed ? 'stubbed' : 'sent'
    await query(
      `UPDATE billing_notifications SET status = $2, recipient = $3, error = $4, sent_at = now() WHERE id = $1`,
      [row.id, status, to, result?.error || null],
    )
  }
  return rows.length
}

export { TEMPLATES }
