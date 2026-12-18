import { getSaleFamily, isInvoiceDocument, listSaleFamilies, listSales, refundSale } from './sales.model.js'
import { resolveListBranchId } from '../staff/staff.access.js'
import { isTenantWideAdmin } from '../../../utils/branchScope.util.js'
import { ROLES } from '../../../config/constants.js'
import { success, fail, failFromError } from '../../../utils/response.util.js'

export async function salesList(req, res) {
  try {
    const branchId = resolveListBranchId(req, req.validated.query.branchId)
    const filters = {
      q: req.validated.query.q,
      date: req.validated.query.date,
      from: req.validated.query.from,
      to: req.validated.query.to,
      categoryId: req.validated.query.categoryId,
      subcategoryId: req.validated.query.subcategoryId,
      productId: req.validated.query.productId,
      variantId: req.validated.query.variantId,
      branchId,
      includeEmployee: isTenantWideAdmin(req.user?.role),
      includeBranchSaleDetails: req.user?.role === ROLES.BRANCH_MANAGER,
    }
    return success(res, await listSaleFamilies(req.tenantId, filters))
  } catch (err) {
    return failFromError(res, err, 'Failed to retrieve sales logs')
  }
}

export async function processRefund(req, res) {
  const { id } = req.validated.params
  try {
    const branchId = resolveListBranchId(req, req.validated.query?.branchId)
    if (await isInvoiceDocument(req.tenantId, id, branchId)) {
      return fail(res, 'Use the POS to issue a return or exchange for this invoice.', 409)
    }
    const row = id.length === 8 ? null : await refundSale(req.tenantId, id, { branchId })
    return row ? success(res, row) : fail(res, 'Sale record not found or already refunded', 404)
  } catch (err) {
    return failFromError(res, err, 'Failed to process refund')
  }
}

export async function saleDetail(req, res) {
  try {
    const result = await getSaleFamily(req.tenantId, req.validated.params.id, {
      branchId: resolveListBranchId(req),
      includeEmployee: true,
      includeBranchSaleDetails: req.user?.role === ROLES.BRANCH_MANAGER,
    })
    return result ? success(res, result) : fail(res, 'Invoice not found', 404)
  } catch (err) {
    return failFromError(res, err, 'Failed to load invoice')
  }
}

export async function saleExportDetails(req, res) {
  try {
    const branchId = resolveListBranchId(req)
    const [sale] = await listSales(req.tenantId, {
      branchId,
      reference: req.validated.params.id,
      includeEmployee: true,
    })
    if (!sale) return fail(res, 'Sale not found', 404)
    return success(res, sale)
  } catch (err) {
    return failFromError(res, err, 'Failed to load sale for export')
  }
}
