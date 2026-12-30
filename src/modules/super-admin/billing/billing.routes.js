import { Router } from 'express'
import { asyncHandler } from '../../../middlewares/error.middleware.js'
import { query } from '../../../config/db.js'
import { licenseFileContent, LICENSE_FILE_KINDS } from './billing.files.js'
import { success, fail } from '../../../utils/response.util.js'
import * as m from '../superAdmin.model.js'
import * as s from './billing.service.js'
import { invoicePdf, invoiceFileName } from './billing.pdf.js'

// Mounted under superAdminAuth (see superAdmin.routes.js), so every route here is super-admin only.
const router = Router()
const h = asyncHandler

async function actorOf(req) {
  const admin = await m.findAdminById(req.superAdmin.id)
  return admin?.name || admin?.email || 'Super Admin'
}

async function tenantIdOf(req) {
  const company = await m.getCompany(req.params.companyId)
  if (!company) throw Object.assign(new Error('Company not found.'), { status: 404 })
  return company.id
}

// Errors thrown by the service carry a status (httpError). Everything else is a 500.
function sendError(res, err) {
  const status = err.status || 500
  return fail(res, status < 500 ? err.message : 'Something went wrong. Please try again.', status)
}

const wrapped = (fn) => h(async (req, res) => {
  try {
    const data = await fn(req, res)
    return success(res, data ?? null)
  } catch (err) {
    if (err.status && err.status < 500) return sendError(res, err)
    throw err
  }
})

// Tiers
router.get('/tiers', wrapped((req) => s.listTiers({ kind: req.query.kind, status: req.query.status, q: req.query.q })))
router.post('/tiers', wrapped(async (req) => s.createTier(req.body, await actorOf(req))))
router.patch('/tiers/:id', wrapped(async (req) => s.updateTier(req.params.id, req.body, await actorOf(req))))
router.post('/tiers/:id/impact', wrapped((req) => s.tierEditImpact(req.params.id, req.body)))
router.post('/tiers/:id/status', wrapped(async (req) => s.setTierStatus(req.params.id, Boolean(req.body.active), await actorOf(req))))
router.post('/tiers/:id/default', wrapped(async (req) => s.setDefaultTier(req.params.id, await actorOf(req))))
router.delete('/tiers/:id', wrapped(async (req) => s.deleteTier(req.params.id, await actorOf(req))))

// Companies
router.get('/companies/:companyId/plan', wrapped(async (req) => s.companyPlan(await tenantIdOf(req))))
router.post('/companies/:companyId/plan/cancel-scheduled', wrapped(async (req) => s.cancelScheduled(await tenantIdOf(req), await actorOf(req))))
router.post('/companies/:companyId/plan', wrapped(async (req) => s.assignPlan(await tenantIdOf(req), req.body.tierId, await actorOf(req), { startsAt: req.body.startsAt || null, immediate: req.body.immediate === true })))
router.post('/companies/:companyId/custom-tier', wrapped(async (req) =>
  s.createCustomTier(await tenantIdOf(req), req.body, await actorOf(req))))
router.post('/companies/:companyId/enterprise', wrapped(async (req) =>
  s.createEnterpriseLicense(await tenantIdOf(req), req.body, await actorOf(req))))
// Enterprise milestones: set the send date of the next milestone, with optional rebalanced prices (Flow 8.3).
router.post('/milestones/:id/schedule', wrapped(async (req) => s.scheduleMilestone(req.params.id, req.body, await actorOf(req))))
// Enterprise licences: the list for the Invoices module, and the contract or signed copy PDF.
router.get('/licenses', wrapped(() => s.listLicenses()))
// Flow 8.6: edit a live licence (name, branding, notes, delivery type, limits, fee with rebalanced unissued milestones).
router.patch('/licenses/:tierId', wrapped(async (req) => s.updateLicense(req.params.tierId, req.body, await actorOf(req))))
router.get('/licenses/:tierId/files/:kind', asyncHandler(async (req, res) => {
  if (!LICENSE_FILE_KINDS.includes(req.params.kind)) return res.status(404).end()
  const file = await licenseFileContent({ query }, req.params.tierId, req.params.kind)
  if (!file) return res.status(404).end()
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${file.fileName.replace(/"/g, '')}"` })
  return res.send(file.content)
}))

// Invoices
router.get('/invoices', wrapped((req) => s.listInvoices(req.query)))
router.get('/assignments', wrapped(() => s.listAssignments()))
router.post('/invoices', wrapped(async (req) => s.createManualInvoice(req.body, await actorOf(req))))
router.get('/invoices/:id', wrapped((req) => s.getInvoice(req.params.id)))
router.get('/invoices/:id/pdf', asyncHandler(async (req, res) => {
  const inv = await s.getInvoice(req.params.id)
  const settings = await s.getSettings()
  const buf = await invoicePdf({ ...inv, support: { supportEmail: settings.supportEmail, supportPhone: settings.supportPhone } })
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${invoiceFileName(inv.displayId)}"` })
  return res.send(buf)
}))
router.post('/invoices/:id/reminder', wrapped(async (req) => s.sendReminder(req.params.id, await actorOf(req))))
router.post('/invoices/:id/paid', wrapped(async (req) => s.markPaid(req.params.id, req.body, await actorOf(req))))
router.post('/invoices/:id/unpaid', wrapped(async (req) => s.markUnpaid(req.params.id, req.body, await actorOf(req))))
router.post('/invoices/:id/cancel', wrapped(async (req) => s.cancelInvoice(req.params.id, req.body, await actorOf(req))))

// Settings and audit
router.get('/settings', wrapped(() => s.getSettings()))
router.patch('/settings', wrapped(async (req) => s.updateSettings(req.body, await actorOf(req))))
router.get('/audit', wrapped((req) => s.listAudit({ page: req.query.page })))

export default router
