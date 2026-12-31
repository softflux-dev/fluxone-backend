import bcrypt from 'bcryptjs'
import { randomInt, randomUUID } from 'node:crypto'
import { Resolver } from 'node:dns/promises'
import { z } from 'zod'
import { query } from '../config/db.js'
import { sendAccountCreationOtpEmail } from '../mail/mail.service.js'
import { isBlockedAccountEmailDomain } from './accountEmailDomains.js'

export function verificationError(message, status = 400) {
  return Object.assign(new Error(message), { status, code: 'ACCOUNT_EMAIL_VERIFICATION' })
}

const emailSchema = z.email().max(190)
const missing = (error) => ['ENODATA', 'ENOTFOUND'].includes(error?.code)
export async function validateAccountEmail(value, resolver = new Resolver({ timeout: 1500, tries: 2 })) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (!emailSchema.safeParse(email).success) throw verificationError('Enter a valid email address, such as name@example.com.')
  const domain = email.split('@').at(-1)
  if (await isBlockedAccountEmailDomain(domain)) {
    throw verificationError('Temporary email addresses are not accepted. Enter a permanent email address.')
  }

  let mx
  const unavailable = () => verificationError('Could not check the email domain. Try again shortly.', 503)
  try {
    mx = await resolver.resolveMx(domain)
  } catch (err) {
    if (err.code === 'ENOTFOUND') throw verificationError('This email domain does not exist. Check the address.')
    if (err.code !== 'ENODATA') throw unavailable()
  }

  if (mx?.some(({ exchange }) => exchange && exchange !== '.')) return email
  if (!mx?.length) {
    const records = await Promise.allSettled([resolver.resolve4(domain), resolver.resolve6(domain)])
    if (records.some((result) => result.status === 'fulfilled' && result.value.length)) return email
    if (records.some((result) => result.status === 'rejected' && !missing(result.reason))) throw unavailable()
  }
  throw verificationError('This email domain cannot receive mail. Enter a different address.')
}

export async function issueAccountEmailVerification(binding, {
  run = query, validate = validateAccountEmail, send = sendAccountCreationOtpEmail,
} = {}) {
  const email = await validate(binding.email)
  const id = randomUUID()
  const otp = String(randomInt(1_000_000)).padStart(6, '0')
  const hash = await bcrypt.hash(otp, 10)
  const { rowCount } = await run(
    `INSERT INTO account_creation_email_verifications
       (id, creator, flow, context, email, otp_hash, sent_at, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,now(),now() + interval '10 minutes')
     ON CONFLICT (creator, flow) DO UPDATE
     SET id=EXCLUDED.id, context=EXCLUDED.context, email=EXCLUDED.email, otp_hash=EXCLUDED.otp_hash,
         sent_at=EXCLUDED.sent_at, expires_at=EXCLUDED.expires_at, attempts=0, verified_at=NULL, consumed_at=NULL
     WHERE account_creation_email_verifications.sent_at <= now() - interval '1 minute'`,
    [id, binding.creator, binding.flow, binding.context, email, hash],
  )
  if (rowCount !== 1) throw verificationError('Wait one minute before resending the code.', 429)
  const delivery = await send({ email, otp })
  if (!delivery.sent) throw verificationError('The verification email could not be sent. Try again in one minute.', 503)
  return { id, expiresInSeconds: 600, resendAfterSeconds: 60 }
}

export async function verifyAccountEmailOtp(id, otp, binding, run = query) {
  if (!z.uuid().safeParse(id).success || typeof binding.email !== 'string' || typeof otp !== 'string' || !/^\d{6}$/.test(otp)) return false
  const scope = [id, binding.creator, binding.flow, binding.context, binding.email.trim().toLowerCase()]
  const { rows: [request] } = await run(
    `UPDATE account_creation_email_verifications SET attempts=attempts+1
      WHERE id=$1 AND creator=$2 AND flow=$3 AND context=$4 AND email=$5
        AND expires_at>now() AND attempts<5 AND verified_at IS NULL AND consumed_at IS NULL
      RETURNING otp_hash AS hash`, scope,
  )
  if (!request || !(await bcrypt.compare(otp, request.hash))) return false
  const { rowCount } = await run(
    `UPDATE account_creation_email_verifications SET verified_at=now()
      WHERE id=$1 AND creator=$2 AND flow=$3 AND context=$4 AND email=$5
        AND expires_at>now() AND verified_at IS NULL AND consumed_at IS NULL`, scope,
  )
  return rowCount === 1
}

export async function accountEmailVerificationStatus(id, creator, flow, run = query) {
  if (!z.uuid().safeParse(id).success) return { status: 'expired' }
  const { rows: [row] } = await run(
    `SELECT verified_at IS NOT NULL AS verified, attempts
      FROM account_creation_email_verifications
      WHERE id=$1 AND creator=$2 AND flow=$3 AND consumed_at IS NULL AND expires_at>now()`,
    [id, creator, flow],
  )
  return { status: !row ? 'expired' : row.verified ? 'verified' : row.attempts >= 5 ? 'locked' : 'pending' }
}

export async function consumeAccountEmailVerification(client, id, binding, loginId = binding.email) {
  if (!z.uuid().safeParse(id).success) throw verificationError('Verify the recipient?s email before creating the account.')
  const { rowCount } = await client.query(
    `UPDATE account_creation_email_verifications SET consumed_at=now()
      WHERE id=$1 AND creator=$2 AND flow=$3 AND context=$4 AND email=$5
        AND verified_at IS NOT NULL AND consumed_at IS NULL AND expires_at>now()`,
    [id, binding.creator, binding.flow, binding.context, binding.email.trim().toLowerCase()],
  )
  if (rowCount !== 1) throw verificationError('Email verification is missing, expired or no longer matches this account. Send a new code.')

  // Serialize identity availability checks for concurrent creation requests, even with different OTPs.
  const identities = [...new Set([binding.email, loginId].map((value) => value.trim().toLowerCase()))].sort()
  for (const identity of identities) {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('account-creation-identity'), hashtext($1))", [identity])
  }
}
