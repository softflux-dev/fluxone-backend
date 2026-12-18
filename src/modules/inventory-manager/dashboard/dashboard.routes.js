import { Router } from 'express'
import { dashboard } from './dashboard.controller.js'
import { asyncHandler } from '../../../middlewares/error.middleware.js'
import { requirePermission } from '../../../middlewares/role.middleware.js'
import { validate } from '../../../middlewares/validate.middleware.js'
import { dashboardQuerySchema } from './dashboard.validator.js'

const router = Router()

// One dashboard call: KPIs, the alert page, and the stock graph (GET /api/inventory/dashboard)
router.get('/', requirePermission('dashboard:read'), validate(dashboardQuerySchema), asyncHandler(dashboard))

export default router
