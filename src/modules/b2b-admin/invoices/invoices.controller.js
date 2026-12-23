import { companyInvoice, companyInvoices, companyOverview } from '../../super-admin/billing/billing.company.js'
import { invoicePdf, invoiceFileName } from '../../super-admin/billing/billing.pdf.js'
import { fail, success } from '../../../utils/response.util.js'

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
