import { Router } from 'express'
import { overview, company } from './dashboard.controller.js'
import { branchDetail } from './branch-detail.controller.js'
import { asyncHandler } from '../../../middlewares/error.middleware.js'
import { validate } from '../../../middlewares/validate.middleware.js'
import { adminDashboardQuerySchema, adminBranchDetailSchema, adminCompanyQuerySchema } from './dashboard.validator.js'

const router = Router()

router.get('/', validate(adminDashboardQuerySchema), asyncHandler(overview))
router.get('/company', validate(adminCompanyQuerySchema), asyncHandler(company))
router.get('/branch/:branchId', validate(adminBranchDetailSchema), asyncHandler(branchDetail))

export default router
