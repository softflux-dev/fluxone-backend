import { Router } from 'express'
import { asyncHandler } from '../../../middlewares/error.middleware.js'
import { invoiceDetail, invoicesList, invoicesOverview } from './invoices.controller.js'

const router = Router()

router.get('/overview', asyncHandler(invoicesOverview))
router.get('/', asyncHandler(invoicesList))
router.get('/:id', asyncHandler(invoiceDetail))

export default router
