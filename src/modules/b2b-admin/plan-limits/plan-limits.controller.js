import { withTransaction } from '../../../config/db.js'
import { planBlockSummary, setItemBlock } from '../../super-admin/billing/billing.planblock.js'
import { fail, success } from '../../../utils/response.util.js'

// Plan limits for the logged-in company (D29): what is over, and which items are blocked.
export async function planLimitsGet(req, res) {
  return success(res, await planBlockSummary(req.tenantId))
}

// Block or unblock one item. Unblocking is refused when the plan has no room for it.
export async function planLimitPatch(req, res) {
  const { type, id } = req.params
  if (typeof req.body?.blocked !== 'boolean') return fail(res, 'Send blocked as true or false.', 400)
  try {
    await withTransaction((client) => setItemBlock(client, req.tenantId, { type, id, blocked: req.body.blocked }))
  } catch (err) {
    if (err.status) return fail(res, err.message, err.status, { code: err.code })
    throw err
  }
  return success(res, await planBlockSummary(req.tenantId))
}
