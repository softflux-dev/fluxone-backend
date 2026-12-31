import { consumeAccountEmailVerification } from '../../services/accountEmailVerification.js'
import { accountEmailBinding } from '../accountEmailVerification.routes.js'
import bcrypt from 'bcryptjs'
import crypto from 'node:crypto'
import { query, withTransaction } from '../../config/db.js'
import { BCRYPT_COST, ROLE_IDS, ROLES } from '../../config/constants.js'
import { fail, failFromError, success } from '../../utils/response.util.js'
import { assertIdentityAvailable } from '../../utils/identity.util.js'
import { normalizeImageUrl, resolveUploadUrl } from '../../utils/uploadUrl.util.js'
import { buildPaginationMeta, parsePagination } from '../../utils/pagination.util.js'
import {
  buildSessionExpiryDates, generateOpaqueToken, hashesEqual, hashToken, newSessionId, secondsUntil,
} from '../../utils/sessionToken.util.js'
import { clearLoginFailures, isLoginLocked, recordLoginFailure } from '../../services/authLockout.service.js'
import { revokeAllForTenant, revokeAllForUser } from '../auth/auth_sessions.model.js'
import {
  sendAdminDetailsUpdatedEmail, sendAdminEmailChangedEmails, sendCompanyAccessEmail, sendSetPasswordEmail, sendSuperAdminOtpEmail,
} from '../../mail/mail.service.js'
import * as m from './superAdmin.model.js'
import { createEnterpriseLicenseIn } from './billing/billing.service.js'
import { checkFile, createRequirementIn, notesHaveContent, sanitizeNotes } from './requirements/requirements.service.js'
import { dispatchPending } from './billing/billing.notify.js'
import { broadcastTenantBlock } from '../sync/syncHub.js'

export const INVITE_TTL_HOURS = 72
const OTP_TTL_MINUTES = 10
const OTP_MAX_ATTEMPTS = 5
// Company updates use a shared message so they do not reveal which identity field clashed.
const DUPLICATE_MESSAGE = 'A company with this name or email already exists. Review before continuing.'
const COMPANY_NAME_EXISTS_MESSAGE = 'A company with this name already exists.'
const LINK_EXPIRED = 'This link has expired or was already used. Ask your administrator to resend it.'

const httpError = (status, message) => Object.assign(new Error(message), { status })
const companyNameExistsError = () => Object.assign(httpError(409, COMPANY_NAME_EXISTS_MESSAGE), { apiCode: 'COMPANY_NAME_EXISTS' })
const norm = (s) => String(s || '').trim().toLowerCase()
const normSpaces = (s) => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase()
const inFlight = (p) => p.catch((e) => console.error('[super-admin] background task failed:', e?.message))
const publicAdmin = (a) => ({ id: a.id, name: a.name, email: a.email, phone: a.phone || '', designation: a.designation || '', image: normalizeImageUrl(a.image), role: 'super_admin' })

function createPlaceholderPasswordHash() {
  return bcrypt.hash(crypto.randomBytes(24).toString('base64url'), BCRYPT_COST)
}

function firstClientOrigin() {
  return (process.env.CLIENT_ORIGIN || '').split(',')[0].trim().replace(/\/$/, '')
}

function inviteLink(token, base = firstClientOrigin() || 'http://localhost:5173') {
  return `${base}/set-password?token=${encodeURIComponent(token)}`
}

function unblockLinkOrigin() {
  const base = firstClientOrigin()
  if (process.env.NODE_ENV !== 'production') return base || 'http://localhost:5173'
  let url
  try { url = new URL(base) } catch { /* Report invalid configuration below. */ }
  if (url?.protocol !== 'https:' || url.origin !== base ||
      /^(localhost|127\.|0\.0\.0\.0$|\[::1\]$)/i.test(url.hostname)) {
    throw httpError(500, 'Configure the company app HTTPS origin before restoring access.')
  }
  return base
}

// Writes a fresh 72h invite (earlier ones stop working) and returns the raw token for the email.
async function issueInvite(run, { userId, tenantId }) {
  const token = generateOpaqueToken()
  await m.expireOpenInvites(run, userId)
  await m.createInvite(run, { userId, tenantId, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + INVITE_TTL_HOURS * 3_600_000) })
  return token
}

const slugify = (name) =>
  `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'company'}-${crypto.randomBytes(3).toString('hex')}`

// ---- Auth ---------------------------------------------------------------------------------

// Constant-ish timing: always run one bcrypt compare, even for unknown emails.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 4)

export async function login(req, res) {
  const { email, password } = req.validated.body
  const ip = req.ip || 'unknown'
  const key = `sa:${norm(email)}`
  const lock = await isLoginLocked(key, ip)
  if (lock.locked) {
    res.set('Retry-After', String(lock.retryAfterSec || 60))
    return fail(res, `Too many failed attempts. Try again in ${lock.retryAfterSec || 60} seconds.`, 429)
  }
  const admin = await m.findAdminByEmail(email)
  const ok = await bcrypt.compare(password, admin?.passwordHash || DUMMY_HASH)
  if (!admin || !ok || !admin.isActive) {
    await recordLoginFailure(key, ip)
    return fail(res, 'Invalid email or password', 401)
  }
  await clearLoginFailures(key, ip)

  const token = generateOpaqueToken()
  const { expiresAt, absoluteExpiresAt } = buildSessionExpiryDates()
  const created = await m.createAdminSession({
    id: newSessionId(), adminId: admin.id, tokenHash: hashToken(token), expiresAt, absoluteExpiresAt, passwordHash: admin.passwordHash,
  })
  if (!created) return fail(res, 'Invalid email or password', 401)
  return success(res, { token, expiresAt: expiresAt.toISOString(), expiresIn: secondsUntil(expiresAt), user: publicAdmin(admin) })
}

export async function logout(req, res) {
  await m.revokeAdminSession(req.superAdminTokenHash)
  return success(res, { loggedOut: true })
}

export async function me(req, res) {
  const admin = await m.findAdminById(req.superAdmin.id)
  return admin ? success(res, publicAdmin(admin)) : fail(res, 'User not found', 404)
}

// ---- Settings -------------------------------------------------------------------------------

export async function updateMe(req, res) {
  const image = req.file ? resolveUploadUrl(req.file) : null
  if (req.file && !image) return fail(res, 'Could not save the profile image.', 422)
  const admin = await m.updateAdminProfile(req.superAdmin.id, { ...req.validated.body, image })
  return admin ? success(res, publicAdmin(admin)) : fail(res, 'User not found', 404)
}

export async function requestEmailOtp(req, res) {
  const { email, password } = req.validated.body
  const admin = await m.findAdminById(req.superAdmin.id)
  if (!(await bcrypt.compare(password, admin.passwordHash))) return fail(res, 'Password is incorrect', 400)
  if (norm(email) === norm(admin.email)) return fail(res, 'This is already your email address', 422)
  if (await m.emailTaken(email, admin.id)) return fail(res, 'This email is already in use', 409)

  const otp = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0')
  await m.saveEmailOtp({ adminId: admin.id, newEmail: email.trim(), codeHash: hashToken(otp), expiresAt: new Date(Date.now() + OTP_TTL_MINUTES * 60_000) })
  const sent = await sendSuperAdminOtpEmail({ toEmail: email.trim(), otp, expiresInMinutes: OTP_TTL_MINUTES })
  if (sent.stubbed && process.env.NODE_ENV !== 'production') console.info('[mail] Stub super-admin OTP', otp)
  return success(res, { expiresInMinutes: OTP_TTL_MINUTES })
}

export async function verifyEmailOtp(req, res) {
  const adminId = req.superAdmin.id
  const row = await m.findEmailOtp(adminId)
  if (!row || new Date(row.expiresAt) <= Date.now()) return fail(res, 'This code has expired. Request a new one.', 410)
  if (row.attempts >= OTP_MAX_ATTEMPTS) {
    await m.deleteEmailOtp(adminId)
    return fail(res, 'Too many wrong codes. Request a new one.', 429)
  }
  if (!hashesEqual(row.codeHash, hashToken(req.validated.body.code))) {
    await m.bumpEmailOtpAttempts(adminId)
    return fail(res, `That code is not right. ${OTP_MAX_ATTEMPTS - row.attempts - 1} tries left.`, 422)
  }
  await m.setAdminEmail(adminId, row.newEmail)
  await m.deleteEmailOtp(adminId)
  await m.revokeAllAdminSessions(adminId) // client signs in again with the new email
  return success(res, { email: row.newEmail, signedOut: true })
}

export async function changePassword(req, res) {
  const { currentPassword, newPassword } = req.validated.body
  const admin = await m.findAdminById(req.superAdmin.id)
  if (!(await bcrypt.compare(currentPassword, admin.passwordHash))) return fail(res, 'Current password is incorrect', 400)
  await m.updateAdminPassword(admin.id, await bcrypt.hash(newPassword, BCRYPT_COST))
  await m.revokeAllAdminSessions(admin.id)
  return success(res, { signedOut: true })
}

// ---- Companies ------------------------------------------------------------------------------

export async function dashboard(_req, res) {
  return success(res, await m.dashboard())
}

export async function listCompanies(req, res) {
  const { q, status, industry, country, from, to } = req.validated.query
  const { page, limit, offset } = parsePagination(req.validated.query)
  const { items, stats, total } = await m.listCompanies({ q, status, industry, country, from, to, limit, offset })
  return success(res, { items, stats, pagination: buildPaginationMeta({ page, limit, total }) })
}

export async function companyDetail(req, res) {
  const company = await m.getCompany(req.validated.params.id)
  return company ? success(res, company) : fail(res, 'Company not found', 404)
}

export async function companyHistory(req, res) {
  return success(res, await m.listHistory(req.validated.params.id))
}

export async function setWhiteLabelLogo(req, res) {
  if (!req.file) return fail(res, 'Choose a logo image (JPG, PNG or WebP).', 422)
  const logoUrl = resolveUploadUrl(req.file)
  if (!logoUrl) return fail(res, 'Could not save the logo.', 422)
  const company = await m.getCompany(req.validated.params.id)
  if (!company) return fail(res, 'Company not found', 404)
  await query('UPDATE tenants SET logo_url = $1 WHERE id = $2', [logoUrl, company.id])
  return success(res, { logoUrl })
}

async function assertUnique(run, { name, adminEmail, exceptTenantId = null, exceptUserId = null, emailConflictMessage = DUPLICATE_MESSAGE }) {
  if (adminEmail) {
    try {
      await assertIdentityAvailable(run, { loginId: adminEmail, excludeUserId: exceptUserId })
    } catch (e) {
      throw e.status === 409 ? httpError(409, emailConflictMessage) : e
    }
  }
  if (name != null && (await m.nameExists(run, name, exceptTenantId))) throw companyNameExistsError()
}

// The name recorded on billing history entries, as the billing routes record it.
async function superAdminName(req) {
  const admin = await m.findAdminById(req.superAdmin.id)
  return admin?.name || admin?.email || 'Super Admin'
}

export async function createCompany(req, res) {
  const {
    name, industry, description, country, state, city, address, currency,
    adminName, adminEmail, adminPhone, adminDesignation, enterpriseLicense, requirement,
  } = req.validated.body
  try {
    let token
    let requirementSkippedFiles = []
    const company = await withTransaction(async (client) => {
      await consumeAccountEmailVerification(client, req.validated.body.emailVerificationId,
        accountEmailBinding(req, 'company', req.validated.body))
      const run = (sql, params) => client.query(sql, params)
      // One writer at a time so two simultaneous requests cannot both pass the duplicate check.
      await run(`SELECT pg_advisory_xact_lock(hashtext('super-admin:company-identity'))`)
      await assertUnique(run, {
        name: name, adminEmail: adminEmail, emailConflictMessage: 'An account with this email already exists.',
      })

      const { rows: [t] } = await run(
        `INSERT INTO tenants (name, slug, industry, description, country, state, city, address, default_currency, currency_locked, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true,'active') RETURNING id`,
        [name.replace(/\s+/g, ' '), slugify(name), industry, description, country, state, city, address, currency],
      )
      // Unusable random hash until the admin sets a password from the invite link.
      const passwordHash = await createPlaceholderPasswordHash()
      const { rows: [u] } = await run(
        `INSERT INTO users (tenant_id, role_id, full_name, email, password_hash, phone, designation, is_active, password_set)
         VALUES ($1,$2,$3,$4,$5,NULLIF($6,''),NULLIF($7,''),true,false) RETURNING id`,
        [t.id, ROLE_IDS[ROLES.B2B_ADMIN], adminName, adminEmail, passwordHash, adminPhone, adminDesignation],
      )
      token = await issueInvite(run, { userId: u.id, tenantId: t.id })
      await m.logAudit(run, t.id, 'Account Created', 'super_admin', `Set-password link emailed to ${adminEmail}.`)
      // The licence and its first invoice are saved in this same transaction: a failure leaves no company behind.
      if (enterpriseLicense) {
        await createEnterpriseLicenseIn(client, t.id, enterpriseLicense, await superAdminName(req))
      }
      // Requirement notes (Enterprise only) are saved in this transaction too. No notes and no valid file: no entry.
      if (enterpriseLicense && requirement) {
        const checked = (requirement.files || []).map(checkFile)
        if (notesHaveContent(sanitizeNotes(requirement.notes || '')) || checked.some((c) => c.ok)) {
          const out = await createRequirementIn(client, t.id, requirement, await superAdminName(req))
          requirementSkippedFiles = out.skippedFiles
        } else {
          requirementSkippedFiles = checked.filter((c) => !c.ok).map((c) => ({ name: c.name, reason: c.reason }))
        }
      }
      return m.getCompany(t.id, run)
    })
    if (enterpriseLicense) await dispatchPending()
    inFlight(sendSetPasswordEmail({ toEmail: adminEmail, recipientName: adminName, companyName: company.name, link: inviteLink(token), expiresInHours: INVITE_TTL_HOURS }))
    return success(res, { ...company, requirementSkippedFiles }, 201)
  } catch (err) {
    if (err?.apiCode === 'COMPANY_NAME_EXISTS') return fail(res, err.message, err.status, { code: err.apiCode })
    if (err.code === 'ACCOUNT_EMAIL_VERIFICATION') return fail(res, err.message, err.status, { code: err.code })
    return failFromError(res, err, 'Could not create the company')
  }
}

export async function updateCompany(req, res) {
  const b = req.validated.body
  const { id } = req.validated.params
  const adminImageFile = req.file
  const adminImage = resolveUploadUrl(adminImageFile)
  if (adminImageFile && !adminImage) return fail(res, 'Could not save the company admin photo.', 422)
  try {
    let result
    const company = await withTransaction(async (client) => {
      const run = (sql, params) => client.query(sql, params)
      await run(`SELECT pg_advisory_xact_lock(hashtext('super-admin:company-identity'))`)
      await run(`SELECT 1 FROM tenants WHERE id = $1 FOR UPDATE`, [id])
      const before = await m.getCompany(id, run)
      if (!before) throw httpError(404, 'Company not found')
      if (!before.admin.id) throw httpError(409, 'This company has no Company Admin to update')

      const emailChanged = norm(before.admin.email) !== norm(b.adminEmail)
      await assertUnique(run, {
        name: normSpaces(before.name) === normSpaces(b.name) ? null : b.name,
        adminEmail: emailChanged ? b.adminEmail : null,
        exceptTenantId: id,
        exceptUserId: before.admin.id,
      })

      const changed = []
      const diff = (label, from, to) => { if ((from || '') !== (to || '')) changed.push(label) }
      diff('Company name', before.name, b.name)
      diff('Industry', before.industry, b.industry)
      diff('Country', before.country, b.country)
      diff('State', before.state, b.state)
      diff('City', before.city, b.city)
      diff('Address', before.address, b.address)
      diff('Description', before.description, b.description)
      if (before.currency !== b.currency) changed.push(`Currency (${before.currency} → ${b.currency})`)
      const adminChanged = []
      const adminDiff = (label, from, to) => { if ((from || '') !== (to || '')) { changed.push(label); adminChanged.push(label) } }
      adminDiff('Admin name', before.admin.name, b.adminName)
      adminDiff('Admin email', before.admin.email, b.adminEmail)
      adminDiff('Admin phone', before.admin.phone, b.adminPhone)
      adminDiff('Designation', before.admin.designation, b.adminDesignation)
      if (adminImage) adminDiff('Admin profile photo', before.admin.image, adminImage)
      if (!changed.length) return before

      // Currency changes only affect new activity; existing transactions keep their currency.
      await run(
        `UPDATE tenants SET name=$2, industry=$3, country=$4, state=$5, city=$6, address=$7, description=$8, default_currency=$9, currency_locked=true WHERE id=$1`,
        [id, b.name.replace(/\s+/g, ' ').trim(), b.industry, b.country, b.state, b.city, b.address, b.description, b.currency],
      )
      const { rowCount } = await run(
        `UPDATE users SET full_name=$2, email=$3, phone=NULLIF($4,''), designation=NULLIF($5,''), image_url=COALESCE($6,image_url)
          WHERE id=$1 AND tenant_id=$7 AND role_id=$8`,
        [before.admin.id, b.adminName, b.adminEmail, b.adminPhone, b.adminDesignation, adminImage, id, ROLE_IDS[ROLES.B2B_ADMIN]],
      )
      if (rowCount !== 1) throw httpError(409, 'The Company Admin account could not be updated')
      const effect = emailChanged
        ? ' Company Admin signed out everywhere; old and new email addresses notified.'
        : adminChanged.length ? ' Company Admin notified by email.' : ''
      await m.logAudit(run, id, 'Details Updated', 'super_admin', `Updated: ${changed.join(', ')}.${effect}`)
      result = { before, emailChanged, adminChanged }
      return m.getCompany(id, run)
    })

    if (result?.emailChanged) {
      // shortcut: revoke after commit (not in the same tx); a failure here is logged, not retried — move into the tx if it ever matters.
      await revokeAllForUser(company.admin.id, id)
      inFlight(sendAdminEmailChangedEmails({ recipientName: company.admin.name, companyName: company.name, oldEmail: result.before.admin.email, newEmail: company.admin.email }))
    } else if (result?.adminChanged.length) {
      inFlight(sendAdminDetailsUpdatedEmail({ toEmail: company.admin.email, recipientName: company.admin.name, companyName: company.name, changed: result.adminChanged }))
    }
    return success(res, company)
  } catch (err) {
    return failFromError(res, err, 'Could not update the company')
  }
}

export async function setBlocked(req, res, blocked) {
  const { id } = req.validated.params
  const reason = blocked ? req.validated.body?.reason || '' : ''
  try {
    const resetOrigin = blocked ? null : unblockLinkOrigin()
    const placeholderHash = blocked ? null : await createPlaceholderPasswordHash()
    let resetLink
    const company = await withTransaction(async (client) => {
      const run = (sql, params) => client.query(sql, params)
      const { rows } = await run(`SELECT status FROM tenants WHERE id = $1 FOR UPDATE`, [id])
      if (!rows[0]) throw httpError(404, 'Company not found')
      if ((rows[0].status === 'blocked') === blocked) throw httpError(409, blocked ? 'This company is already blocked' : 'This company is not blocked')
      await run(`UPDATE tenants SET status=$2, blocked_reason=NULLIF($3,''), blocked_at=CASE WHEN $4::boolean THEN now() END WHERE id=$1`, [id, blocked ? 'blocked' : 'active', reason, blocked])

      if (blocked) {
        await revokeAllForTenant(id, run)
      } else {
        const current = await m.getCompany(id, run)
        const userId = current?.admin.id
        if (!userId) throw httpError(409, 'This company has no Company Admin to reset')
        const { rowCount } = await run(
          `UPDATE users SET password_hash = $3, password_set = false
            WHERE id = $1 AND tenant_id = $2 AND role_id = $4`,
          [userId, id, placeholderHash, ROLE_IDS[ROLES.B2B_ADMIN]],
        )
        if (rowCount !== 1) throw httpError(409, 'The Company Admin account could not be updated')
        const token = await issueInvite(run, { userId, tenantId: id })
        resetLink = inviteLink(token, resetOrigin)
      }

      const note = blocked
        ? reason || 'Every user of this company lost access.'
        : 'Company access restored. Password reset required for the designated Company Admin.'
      await m.logAudit(run, id, blocked ? 'Account Blocked' : 'Account Unblocked', 'super_admin', note)
      return m.getCompany(id, run)
    })

    broadcastTenantBlock(id, blocked)
    inFlight(sendCompanyAccessEmail({
      toEmail: company.admin.email,
      recipientName: company.admin.name,
      companyName: company.name,
      blocked,
      resetLink,
      expiresInHours: INVITE_TTL_HOURS,
    }).then((result) => {
      if (!blocked && !result.sent) console.error('[super-admin] Unblock reset email was not delivered', { tenantId: id, stubbed: result.stubbed })
    }))
    return success(res, company)
  } catch (err) {
    return failFromError(res, err, 'Could not update the company status')
  }
}
export const blockCompany = (req, res) => setBlocked(req, res, true)
export const unblockCompany = (req, res) => setBlocked(req, res, false)

export async function resendInvite(req, res) {
  const { id } = req.validated.params
  try {
    let token
    const company = await withTransaction(async (client) => {
      const run = (sql, params) => client.query(sql, params)
      const c = await m.getCompany(id, run)
      if (!c || !c.admin.id) throw httpError(404, 'Company not found')
      if (c.passwordSet) throw httpError(409, 'The Company Admin has already set a password')
      token = await issueInvite(run, { userId: c.admin.id, tenantId: id })
      await m.logAudit(run, id, 'Set-Password Link Resent', 'super_admin', `New link emailed to ${c.admin.email}. Valid for ${INVITE_TTL_HOURS} hours.`)
      return c
    })
    inFlight(sendSetPasswordEmail({ toEmail: company.admin.email, recipientName: company.admin.name, companyName: company.name, link: inviteLink(token), expiresInHours: INVITE_TTL_HOURS, resend: true }))
    return success(res, { sentTo: company.admin.email, expiresInHours: INVITE_TTL_HOURS })
  } catch (err) {
    return failFromError(res, err, 'Could not resend the link')
  }
}

// ---- Public set-password (Company Admin) ----------------------------------------------------

export async function setPasswordInfo(req, res) {
  const invite = await m.findInvite(hashToken(req.validated.params.token))
  return invite ? success(res, { email: invite.email, companyName: invite.companyName }) : fail(res, LINK_EXPIRED, 410)
}

export async function setPassword(req, res) {
  const { token, password } = req.validated.body
  const hash = await bcrypt.hash(password, BCRYPT_COST)
  try {
    await withTransaction(async (client) => {
      // Single UPDATE consumes the token, so a double-submit cannot use it twice.
      const { rows } = await client.query(
        `UPDATE password_resets SET used_at = now()
          WHERE token_hash = $1 AND purpose = 'invite' AND used_at IS NULL AND expires_at > now()
          RETURNING user_id AS "userId"`,
        [hashToken(token)],
      )
      if (!rows[0]) throw httpError(410, LINK_EXPIRED)
      await client.query(`UPDATE users SET password_hash = $2, password_set = true WHERE id = $1`, [rows[0].userId, hash])
    })
    return success(res, { passwordSet: true })
  } catch (err) {
    return failFromError(res, err, 'Could not set the password')
  }
}
