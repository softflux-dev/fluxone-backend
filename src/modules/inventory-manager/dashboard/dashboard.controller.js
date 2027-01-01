import { getEmployeePerformanceDetail, listRoster } from '../../branch-manager/performance/performance.model.js'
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

export async function myPerformance(req, res) {
  try {
    const { id, branchId, tenantId } = req.user
    if (!id || !branchId || !tenantId) {
      return res.status(403).json({ success: false, error: 'A branch account is required.' })
    }
    const rows = await listRoster(tenantId, { branchId, staffUserId: id })
    const own = rows.find(row => row.userId === id && row.branchId === branchId)
    if (!own) return success(res, null)
    const { score, trendDirection, trendDelta, ratingLabel, lastScoredAt } = own
    const current = { score, trendDirection, trendDelta, ratingLabel, lastScoredAt }
    if (score == null) return success(res, current)

    const limit = Number(req.query?.limit)
    const page = Number(req.query?.page)
    const { summary, chart, timeline } = await getEmployeePerformanceDetail(tenantId, {
      branchId,
      staffId: own.staffId,
      timelinePage: Number.isSafeInteger(page) && page > 0 ? page : 1,
      timelineLimit: [5, 10, 25, 50].includes(limit) ? limit : 5,
    })
    // Only return the employee-facing fields, excluding internal remarks and scale edits.
    const items = timeline.items.map(({
      id, scoredAt, evaluatorName, totalScore, ratingLabel, changeDirection, changeDelta, isFirst, items,
    }) => ({
      id, scoredAt, evaluatorName, totalScore, ratingLabel, changeDirection, changeDelta, isFirst, items,
    }))
    return success(res, {
      ...current,
      summary,
      chart: { points: chart.points },
      timeline: { page: timeline.page, pageCount: timeline.pageCount, total: timeline.total, items },
    })
  } catch (err) {
    return failFromError(res, err)
  }
}
