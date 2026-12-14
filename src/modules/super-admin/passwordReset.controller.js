import bcrypt from 'bcryptjs'
import { randomInt } from 'node:crypto'
import { BCRYPT_COST } from '../../config/constants.js'
import { withTransaction } from '../../config/db.js'
import { sendPasswordResetOtpEmail } from '../../mail/mail.service.js'
import { clearLoginFailures } from '../../services/authLockout.service.js'
import { fail, success } from '../../utils/response.util.js'
import { generateOpaqueToken, hashToken } from '../../utils/sessionToken.util.js'
import { findAdminByEmail, revokeAllAdminSessions, updateAdminPassword } from './superAdmin.model.js'
import * as resets from './passwordReset.model.js'

const OTP_TTL_MINUTES = 10
const RESET_TTL_MINUTES = 10
const RESEND_SECONDS = 60
const MAX_ATTEMPTS = 5
const OTP_HASH_COST = 10
const DUMMY_OTP_HASH = bcrypt.hashSync(generateOpaqueToken(), OTP_HASH_COST)

export async function sendOtp(req, res) {
  const { email } = req.validated.body
  const admin = await findAdminByEmail(email)
  const otp = String(randomInt(0, 1_000_000)).padStart(6, '0')
  const otpHash = await bcrypt.hash(otp, OTP_HASH_COST)
  if (admin?.isActive && await resets.saveOtp({
    adminId: admin.id, email, otpHash, ttlMinutes: OTP_TTL_MINUTES, resendSeconds: RESEND_SECONDS,
  })) {
    void sendPasswordResetOtpEmail({ toEmail: admin.email, otp, expiresInMinutes: OTP_TTL_MINUTES })
      .catch((error) => console.error('[super-admin] Reset email failed:', error.message))
  }
  return success(res, { message: 'If this email is registered, you’ll receive a code.', resendAfterSeconds: RESEND_SECONDS })
}

export async function verifyOtp(req, res) {
  const { email, otp } = req.validated.body
  const resetToken = generateOpaqueToken()
  const verified = await withTransaction(async (client) => {
    const run = client.query.bind(client)
    const attempt = await resets.findOtpForUpdate(run, email, MAX_ATTEMPTS)
    const matches = await bcrypt.compare(otp, attempt?.otpHash ?? DUMMY_OTP_HASH)
    if (!attempt) return false
    if (!matches) {
      await resets.recordFailedAttempt(run, attempt.adminId)
      return false
    }
    return resets.exchangeOtp(run, attempt.adminId, hashToken(resetToken), RESET_TTL_MINUTES)
  })
  return verified ? success(res, { resetToken }) : fail(res, 'Invalid or expired OTP. Request a new code if needed.', 400)
}

export async function resetPassword(req, res) {
  const { resetToken, newPassword } = req.validated.body
  const tokenHash = hashToken(resetToken)
  const admin = await withTransaction(async (client) => {
    const run = client.query.bind(client)
    const account = await resets.findTokenAdminForUpdate(run, tokenHash)
    if (!account || !await resets.consumeToken(run, account.id, tokenHash)) return null
    await updateAdminPassword(account.id, await bcrypt.hash(newPassword, BCRYPT_COST), run)
    await revokeAllAdminSessions(account.id, run)
    return account
  })
  if (!admin) return fail(res, 'Session expired. Please request a new OTP.', 400)

  await clearLoginFailures(`sa:${admin.email}`, req.ip || 'unknown')
    .catch((error) => console.error('[super-admin] Could not clear login failures:', error.message))
  return success(res, { reset: true })
}
