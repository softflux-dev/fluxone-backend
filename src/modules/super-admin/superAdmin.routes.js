import { accountVerificationEndpoint } from '../accountEmailVerification.routes.js'
import { Router } from 'express'
import { asyncHandler } from '../../middlewares/error.middleware.js'
import { validate } from '../../middlewares/validate.middleware.js'
import { upload } from '../../middlewares/upload.middleware.js'
import { authLimiter } from '../../middlewares/rateLimit.middleware.js'
import { superAdminAuth } from './superAdmin.middleware.js'
import { resolveWebRecordRequest } from '../../middlewares/webRecordIds.middleware.js'
import * as c from './superAdmin.controller.js'
import * as c2 from './requests.controller.js'
import * as passwordReset from './passwordReset.controller.js'
import { recoveryLimits as recovery } from './passwordReset.middleware.js'
import * as v from './superAdmin.validator.js'
import billingRouter from './billing/billing.routes.js'
import requirementsRouter from './requirements/requirements.routes.js'

const router = Router()
const h = asyncHandler

router.post('/auth/login', authLimiter, validate(v.loginSchema), h(c.login))
router.post('/auth/forgot-password', recovery.sendIp, validate(v.forgotPasswordSchema), recovery.sendEmail, h(passwordReset.sendOtp))
router.post('/auth/verify-otp', recovery.verifyIp, validate(v.verifyOtpSchema), recovery.verifyEmail, h(passwordReset.verifyOtp))
router.post('/auth/reset-password', recovery.resetIp, validate(v.resetPasswordSchema), h(passwordReset.resetPassword))

// Everything below needs a Super Admin session.
router.use(superAdminAuth, resolveWebRecordRequest)
router.use('/billing', billingRouter)
router.use('/companies', requirementsRouter)
router.post('/auth/logout', h(c.logout))
router.get('/auth/me', h(c.me))

router.patch('/me', upload.single('image'), validate(v.updateProfileSchema), h(c.updateMe))
router.post('/me/email/otp', validate(v.emailOtpSchema), h(c.requestEmailOtp))
router.post('/me/email/verify', validate(v.emailVerifySchema), h(c.verifyEmailOtp))
router.post('/me/password', validate(v.changePasswordSchema), h(c.changePassword))

router.get('/requests', validate(v.listRequestsSchema), h(c2.listRequests))
router.get('/requests/:id', validate(v.requestIdSchema), h(c2.requestDetail))
router.post('/requests/:id/approve', validate(v.requestIdSchema), h(c2.approveRequest))
router.post('/requests/:id/reject', validate(v.rejectRequestSchema), h(c2.rejectRequest))
router.get('/events', c2.events)

router.get('/dashboard', h(c.dashboard))
accountVerificationEndpoint(router, 'company')
router.get('/companies', validate(v.listCompaniesSchema), h(c.listCompanies))
router.post('/companies', validate(v.createCompanySchema, { errorStatus: 400 }), h(c.createCompany))
router.get('/companies/:id', validate(v.companyLookupSchema), h(c.companyDetail))
router.patch('/companies/:id', upload.single('adminImage'), validate(v.updateCompanySchema), h(c.updateCompany))
router.get('/companies/:id/history', validate(v.companyLookupSchema), h(c.companyHistory))
router.post('/companies/:id/white-label-logo', upload.single('logo'), validate(v.companyLookupSchema), h(c.setWhiteLabelLogo))
router.post('/companies/:id/block', validate(v.blockSchema), h(c.blockCompany))
router.post('/companies/:id/unblock', validate(v.companyIdSchema), h(c.unblockCompany))
router.post('/companies/:id/resend-invite', validate(v.companyIdSchema), h(c.resendInvite))

export default router
