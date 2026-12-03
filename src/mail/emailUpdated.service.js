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

/**
 * Call only AFTER the DB update committed. Sends 1 confirmation (new address) + 1 per tenant Admin.
 * Skips unless role is BM/IM and the email really changed. Never throws.
 */
export async function sendEmailUpdatedNotifications(tenantId, { userName, role, branchName, oldEmail, newEmail }) {
  try {
    const roleLabel = ROLE_LABELS[role]
    if (!roleLabel || !isRealEmail(newEmail) || norm(oldEmail) === norm(newEmail) || !norm(oldEmail)) return
    const [company, admins] = await Promise.all([companyName(tenantId), listTenantAdminEmails(tenantId)])
    const base = { roleLabel, branchName, oldEmail, newEmail, companyName: company }
    const jobs = [
      sendEmailUpdatedEmail({ ...base, recipientName: userName, loginUrl: loginAppUrl() }),
      ...admins.map((toEmail) => sendAdminEmailUpdatedEmail({ ...base, managerName: userName, toEmail })),
    ]
    const results = await Promise.allSettled(jobs)
    results.forEach((r) => {
      if (r.status === 'rejected') console.error('[mail] email-updated notice failed:', r.reason?.message)
    })
  } catch (err) {
    console.error('[mail] email-updated notifications failed:', err?.message)
  }
}
