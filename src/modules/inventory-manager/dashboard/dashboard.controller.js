import { getDashboardPanels } from './dashboard.model.js'
import { resolveInventoryScope } from '../shared.access.js'
import { failFromError, success } from '../../../utils/response.util.js'

// Queries run one after another on the shared pool (avoids session-pool exhaustion).
export async function dashboard(req, res) {
  try {
    const { tenantId, branchId } = resolveInventoryScope(req)
    const data = await getDashboardPanels(tenantId, branchId, req.user.id)
    return success(res, data)
  } catch (err) {
    return failFromError(res, err)
  }
}
