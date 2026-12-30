// Billing email outbox (spec 6). Changes queue a row; dispatchPending() sends it after the transaction.
import { query } from '../../../config/db.js'
import { sendBillingEmail } from '../../../mail/mail.service.js'
import { licenseFileContent } from './billing.files.js'
import { invoicePdf } from './billing.pdf.js'
import { buildBillingEmail } from './billing.emails.js'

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
    const vars = {
      name: await nameFor(row.tenantId),
      supportEmail: settings?.supportEmail || 'support',
      supportPhone: settings?.supportPhone || '',
      ...row.vars,
    }
    const email = buildBillingEmail(row.template, vars)
    if (!email) {
      await query(`UPDATE billing_notifications SET status = 'failed', error = 'unknown template' WHERE id = $1`, [row.id])
      continue
    }
    let attachments = []
    try {
      attachments = row.template === 'issued' ? await attachmentsFor(row.invoiceId) : []
    } catch (err) {
      console.error('[billing] invoice attachment failed:', err.message)
      await query(`UPDATE billing_notifications SET status = 'failed', error = $2 WHERE id = $1`, [row.id, `attachments: ${err.message}`])
      continue
    }
    const result = await sendBillingEmail({ to, subject: email.subject, text: email.text, html: email.html, attachments })
    const status = result?.error ? 'failed' : result?.stubbed ? 'stubbed' : 'sent'
    await query(
      `UPDATE billing_notifications SET status = $2, recipient = $3, error = $4, sent_at = now() WHERE id = $1`,
      [row.id, status, to, result?.error || null],
    )
  }
  return rows.length
}
