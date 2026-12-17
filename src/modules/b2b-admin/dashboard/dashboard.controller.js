import { getAdminDashboard } from './dashboard.model.js'
import { getCompanyDetail } from './company-detail.model.js'
import { success, failFromError } from '../../../utils/response.util.js'

export async function overview(req, res) {
  try {
    const data = await getAdminDashboard(req.tenantId, req.validated.query)
    return success(res, data)
  } catch (err) {
    return failFromError(res, err)
  }
}

export async function company(req, res) {
  try {
    const { from, to, branch_ids: branchIds } = req.validated.query
    const data = await getCompanyDetail(req.tenantId, { from, to, branchIds: branchIds ?? null })
    return success(res, data)
  } catch (err) {
    return failFromError(res, err)
  }
}
