import { z } from 'zod'
import { ROLES } from '../config/constants.js'
import { tenantQuery } from '../config/db.js'
import { asyncHandler } from '../middlewares/error.middleware.js'
import { fail, failFromError, success } from '../utils/response.util.js'
import { CREATABLE_STAFF_ROLES, resolveScopedBranchId } from './branch-manager/staff/staff.access.js'
import {
  accountEmailVerificationStatus, issueAccountEmailVerification, verificationError, verifyAccountEmailOtp,
} from '../services/accountEmailVerification.js'

const staffRoles = z.enum(CREATABLE_STAFF_ROLES)
const draftName = z.string().trim().min(1).max(160)
const creator = (req) => req.superAdmin ? 'super:' + req.superAdmin.id : 'user:' + req.user.id

export function accountEmailBinding(req, flow, body) {
  if (flow === 'company') {
    return { creator: creator(req), flow, email: body.adminEmail,
      context: JSON.stringify([ROLES.B2B_ADMIN, draftName.parse(body.name)]) }
  }
  if (flow === 'branch') {
    return { creator: creator(req), flow, email: body.managerEmail,
      context: JSON.stringify([req.tenantId, ROLES.BRANCH_MANAGER, draftName.parse(body.name)]) }
  }
  const role = staffRoles.parse(body.role)
  const branchId = z.uuid().safeParse(resolveScopedBranchId(req, body.branchId))
  if (!branchId.success) throw verificationError('Select a branch or ask your administrator to assign one.')
  return { creator: creator(req), flow, email: role === ROLES.CASHIER ? body.contactEmail : body.email,
    branchId: branchId.data, context: JSON.stringify([req.tenantId, branchId.data, role]) }
}

export function requireVerifiedAccountUpload(flow) {
  return asyncHandler(async (req, res, next) => {
    if (!req.is('multipart/form-data')) return next()
    const proof = await accountEmailVerificationStatus(req.get('X-Email-Verification-Id'), creator(req), flow)
    if (proof.status === 'verified') return next()
    return fail(res, 'Verify the recipient email before uploading account photos.', 400, { code: 'ACCOUNT_EMAIL_VERIFICATION' })
  })
}

export function accountVerificationEndpoint(router, flow, ...guards) {
  router.post('/email-verification', ...guards, asyncHandler(async (req, res) => {
    try {
      const binding = accountEmailBinding(req, flow, req.body || {})
      if (binding.branchId) {
        const { rows } = await tenantQuery(req.tenantId, 'SELECT 1 FROM branches WHERE tenant_id=$1 AND id=$2', [binding.branchId])
        if (!rows.length) return fail(res, 'Branch not found.', 404)
      }
      return success(res, await issueAccountEmailVerification(binding), 201)
    } catch (err) {
      if (err instanceof z.ZodError) return fail(res, 'Complete the email and account details before sending a code.', 400)
      if (err.code === 'ACCOUNT_EMAIL_VERIFICATION') return fail(res, err.message, err.status, { code: err.code })
      return failFromError(res, err, 'Could not send the verification email.')
    }
  }))
  router.post('/email-verification/:id/verify', ...guards, asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      const binding = accountEmailBinding(req, flow, req.body || {})
      if (await verifyAccountEmailOtp(req.params.id, req.body?.otp, binding)) {
        return success(res, { status: 'verified' })
      }
      const { status } = await accountEmailVerificationStatus(req.params.id, binding.creator, flow)
      const message = status === 'locked'
        ? 'Too many incorrect codes. Send a new OTP.'
        : 'The code is invalid, expired, or does not match this account. Check it or send a new OTP.'
      return fail(res, message, 400, { code: 'ACCOUNT_EMAIL_VERIFICATION', details: { status } })
    } catch (err) {
      if (err instanceof z.ZodError) return fail(res, 'Complete the account details before verifying the OTP.', 400)
      if (err.code === 'ACCOUNT_EMAIL_VERIFICATION') return fail(res, err.message, err.status, { code: err.code })
      return failFromError(res, err, 'Could not verify the code.')
    }
  }))
}
