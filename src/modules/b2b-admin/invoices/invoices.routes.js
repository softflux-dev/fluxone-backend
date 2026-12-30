import { Router } from 'express'
import { asyncHandler } from '../../../middlewares/error.middleware.js'
import { invoiceDetail, invoicePdfDownload, invoicesList, invoicesOverview, licenceFileDownload } from './invoices.controller.js'

const router = Router()

router.get('/overview', asyncHandler(invoicesOverview))
router.get('/license/files/:kind', asyncHandler(licenceFileDownload))
router.get('/', asyncHandler(invoicesList))
router.get('/:id', asyncHandler(invoiceDetail))
router.get('/:id/pdf', asyncHandler(invoicePdfDownload))

export default router
