import { getDashboardPanels, getOverviewKpis, listStockAlerts, listStockOutGraph } from './dashboard.model.js'
import { resolveInventoryScope } from '../shared.access.js'
import { fail, failFromError, success } from '../../../utils/response.util.js'
import { paginatedResult } from '../../../utils/pagination.util.js'


// Queries run one after another on the shared pool (avoids session-pool exhaustion).
export async function dashboard(req, res) {
  try {
    const { tenantId, branchId } = resolveInventoryScope(req)
    const query = req.validated.query
    const kpis = await getOverviewKpis(tenantId, { branchId })
    const alerts = await listStockAlerts(tenantId, { ...query, branchId })
    const stockGraphRows = await listStockOutGraph(tenantId, { ...query, branchId })
    const panels = await getDashboardPanels(tenantId, { ...query, branchId })
    return success(res, {
      panels,
      kpis,
      alerts: paginatedResult(alerts.items, alerts),
      stockGraph: stockGraphRows,
    })
  } catch (err) {
    return failFromError(res, err)
  }
}
