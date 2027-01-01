import { Router } from 'express'
import { dashboard } from './dashboard.controller.js'
import { asyncHandler } from '../../../middlewares/error.middleware.js'
import { ROLES } from '../../../config/constants.js'
import { requireRoles, requirePermission } from '../../../middlewares/role.middleware.js'
import { validate } from '../../../middlewares/validate.middleware.js'
import { dashboardQuerySchema } from './dashboard.validator.js'

const router = Router()

router.use(requireRoles(ROLES.INVENTORY_MANAGER))
router.get('/', requirePermission('dashboard:read'), validate(dashboardQuerySchema), asyncHandler(dashboard))

export default router
