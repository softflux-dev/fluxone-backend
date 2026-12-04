import { tenantQuery } from '../config/db.js'
import { ROLES, ROLE_IDS } from '../config/constants.js'
import { loginAppUrl } from '../utils/loginUrl.util.js'
import { sendEmailUpdatedEmail, sendAdminEmailUpdatedEmail } from './mail.service.js'

const ROLE_LABELS = {
  [ROLES.BRANCH_MANAGER]: 'Branch Manager',
  [ROLES.INVENTORY_MANAGER]: 'Inventory Manager',
}
const norm = (v) => String(v || '').trim().toLowerCase()
const isRealEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v || '').trim())

// Ownership model: users/branches carry no created_by — a tenant is owned by its active
// B2B Admin user(s), so those are the Admin recipients (same set the in-app notice uses).
async function listTenantAdminEmails(tenantId) {
  const { rows } = await tenantQuery(
    tenantId,
    `SELECT email FROM users WHERE tenant_id = $1 AND role_id = $2 AND is_active = true`,
    [ROLE_IDS[ROLES.B2B_ADMIN]],
  )
  return [...new Set(rows.map((r) => r.email).filter(isRealEmail))]
}

async function companyName(tenantId) {
  const { rows } = await tenantQuery(tenantId, `SELECT name FROM tenants WHERE id = $1 LIMIT 1`, [])
  return rows[0]?.name || null
}

// shortcut: in-memory retries — lost if the process restarts mid-retry; move to a DB outbox if that ever matters.
const RETRY_DELAYS_MS = [5_000, 30_000]

// sendMail never throws: it returns { sent:false, error } on failure (stubbed = SMTP not configured, don't retry).
async function sendWithRetry(send, delays) {
  for (let attempt = 0; ; attempt++) {
    const r = await send().catch((e) => ({ sent: false, error: e?.message }))
    if (r?.sent || r?.stubbed) return r
    if (attempt >= delays.length) {
      console.error('[mail] email-updated notice gave up:', r?.error)
      return r
    }
    await new Promise((resolve) => setTimeout(resolve, delays[attempt]))
  }
}

/**
 * Call only AFTER the DB update committed. Sends 1 confirmation (new address) + 1 notice (old address)
 * + 1 per tenant Admin (unless notifyAdmins=false). Skips unless role is BM/IM and the email really changed.
 * Never throws. Resolves once recipients are resolved; delivery (with retries) continues in the background
 * so the HTTP response never waits on SMTP. Returns { delivered } (a promise) for tests only.
 */
export async function sendEmailUpdatedNotifications(
  tenantId,
  { userName, role, branchName, oldEmail, newEmail },
  { notifyAdmins = true, retryDelaysMs = RETRY_DELAYS_MS } = {},
) {
  try {
    const roleLabel = ROLE_LABELS[role]
    if (!roleLabel || !isRealEmail(newEmail) || norm(oldEmail) === norm(newEmail) || !norm(oldEmail)) return
    const [company, admins] = await Promise.all([companyName(tenantId), notifyAdmins ? listTenantAdminEmails(tenantId) : []])
    const base = { roleLabel, branchName, oldEmail, newEmail, companyName: company }
    const sends = [
      () => sendEmailUpdatedEmail({ ...base, recipientName: userName, loginUrl: loginAppUrl() }),
      isRealEmail(oldEmail) ? () => sendEmailUpdatedEmail({ ...base, recipientName: userName, audience: 'old' }) : null,
      ...admins.map((toEmail) => () => sendAdminEmailUpdatedEmail({ ...base, managerName: userName, toEmail })),
    ].filter(Boolean)
    return { delivered: Promise.all(sends.map((send) => sendWithRetry(send, retryDelaysMs))) }
  } catch (err) {
    console.error('[mail] email-updated notifications failed:', err?.message)
  }
}
