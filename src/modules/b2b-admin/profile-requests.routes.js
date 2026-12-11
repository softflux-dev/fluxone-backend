import { Router } from 'express'
import { asyncHandler } from '../../middlewares/error.middleware.js'
import { validate } from '../../middlewares/validate.middleware.js'
import { upload } from '../../middlewares/upload.middleware.js'
import { submit, mine, cancel, uploadImage } from '../super-admin/profileRequests.controller.js'
import { submitRequestSchema, requestIdSchema } from '../super-admin/superAdmin.validator.js'

const router = Router()
router.get('/', asyncHandler(mine))
router.post('/image', upload.single('image'), asyncHandler(uploadImage))
router.post('/', validate(submitRequestSchema), asyncHandler(submit))
router.delete('/:id', validate(requestIdSchema), asyncHandler(cancel))
export default router
