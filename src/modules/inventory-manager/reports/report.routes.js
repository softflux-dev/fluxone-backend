import { Router } from 'express'
import {
  inventoryReport,
  lowStockReport,
  purchaseReport,
  stockMovementReport,
} from './report.controller.js'
import { asyncHandler } from '../../../middlewares/error.middleware.js'
import { requirePermission, requireRoles } from '../../../middlewares/role.middleware.js'
import { ROLES } from '../../../config/constants.js'
import { analyticsSchema, inventoryAnalytics } from './inventoryAnalytics.js'
import { validate } from '../../../middlewares/validate.middleware.js'
import { reportQuerySchema } from './report.validator.js'

const router = Router()

router.use(requirePermission('reports:read'))
router.get('/inventory', validate(reportQuerySchema), asyncHandler(inventoryReport))
router.get('/stock-movement', validate(reportQuerySchema), asyncHandler(stockMovementReport))
router.get('/purchases', validate(reportQuerySchema), asyncHandler(purchaseReport))
router.get('/low-stock', validate(reportQuerySchema), asyncHandler(lowStockReport))
router.get('/:tab', requireRoles(ROLES.INVENTORY_MANAGER), validate(analyticsSchema), asyncHandler(inventoryAnalytics))

export default router
