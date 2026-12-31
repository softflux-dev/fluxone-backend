import { companyInvoice, companyInvoices, companyOverview } from '../../super-admin/billing/billing.company.js'
import { invoicePdf, invoiceFileName } from '../../super-admin/billing/billing.pdf.js'
import { licenseFileContent, LICENSE_FILE_KINDS } from '../../super-admin/billing/billing.files.js'
import { query } from '../../../config/db.js'
import { fail, success } from '../../../utils/response.util.js'

// The company's own licence PDFs: the contract and the signed copy. Only the active licence of the caller's company.
export async function licenceFileDownload(req, res) {
  const kind = req.params.kind
  if (!LICENSE_FILE_KINDS.includes(kind)) return fail(res, 'File not found', 404)
  const { rows: [sub] } = await query(
    `SELECT tier_id AS "tierId" FROM billing_subscriptions WHERE tenant_id = $1 AND status = 'active' AND tier_kind = 'enterprise'`,
    [req.tenantId],
  )
  const file = sub ? await licenseFileContent({ query }, sub.tierId, kind) : null
  if (!file) return fail(res, 'File not found', 404)
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${file.fileName.replace(/"/g, '')}"` })
  return res.send(file.content)
}

// Billing for the logged-in company only (spec 7). Read-only.
export async function invoicesOverview(req, res) {
  return success(res, await companyOverview(req.tenantId))
}

export async function invoicesList(req, res) {
  return success(res, await companyInvoices(req.tenantId, { status: req.query.status, page: req.query.page }))
}

export async function invoiceDetail(req, res) {
  const row = await companyInvoice(req.tenantId, req.params.id)
  if (!row) return fail(res, 'Invoice not found', 404)
  return success(res, row)
}

// Downloads the invoice as a PDF (D26). Only this company's invoices are found.
export async function invoicePdfDownload(req, res) {
  const row = await companyInvoice(req.tenantId, req.params.id)
  if (!row) return fail(res, 'Invoice not found', 404)
  const buf = await invoicePdf({ ...row, companyName: row.companyName })
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${invoiceFileName(row.displayId)}"` })
  return res.send(buf)
}
