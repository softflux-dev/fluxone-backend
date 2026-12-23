import { Router } from 'express'
import { asyncHandler } from '../../../middlewares/error.middleware.js'
import { planLimitPatch, planLimitsGet } from './plan-limits.controller.js'

const router = Router()

router.get('/', asyncHandler(planLimitsGet))
router.patch('/:type/:id', asyncHandler(planLimitPatch))

export default router
