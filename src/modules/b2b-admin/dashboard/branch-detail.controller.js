import { getBranchDetail } from './branch-detail.model.js'
import { success, failFromError } from '../../../utils/response.util.js'

export async function branchDetail(req, res) {
  try {
    const data = await getBranchDetail(req.tenantId, {
      branchId: req.validated.params.branchId,
      from: req.validated.query.from,
      to: req.validated.query.to,
    })
    return success(res, data)
  } catch (err) {
    return failFromError(res, err)
  }
}
