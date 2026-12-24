import { normalizeImageUrl } from '../../utils/uploadUrl.util.js'
import { query } from '../../config/db.js'

// ---- Super Admin accounts & sessions -------------------------------------------------

const ADMIN_COLS = `id, full_name AS "name", email, phone, designation, image_url AS "image", is_active AS "isActive", password_hash AS "passwordHash"`

export const findAdminByEmail = async (email) =>
  (await query(`SELECT ${ADMIN_COLS} FROM super_admins WHERE lower(email) = lower($1) LIMIT 1`, [email])).rows[0] || null

export const findAdminById = async (id) =>
  (await query(`SELECT ${ADMIN_COLS} FROM super_admins WHERE id = $1 LIMIT 1`, [id])).rows[0] || null

export async function createAdminSession({ id, adminId, tokenHash, expiresAt, absoluteExpiresAt, passwordHash }) {
  // Serialize with a password reset and recheck the credential used by bcrypt.
  const { rowCount } = await query(
    `INSERT INTO super_admin_sessions (id, super_admin_id, token_hash, expires_at, absolute_expires_at)
     SELECT $1, id, $3, $4, $5 FROM super_admins
      WHERE id = $2 AND password_hash = $6 AND is_active FOR SHARE`,
    [id, adminId, tokenHash, expiresAt, absoluteExpiresAt, passwordHash],
  )
  return rowCount === 1
}

export async function findAdminSession(tokenHash) {
  const { rows } = await query(
    `SELECT s.id, s.expires_at AS "expiresAt", s.absolute_expires_at AS "absoluteExpiresAt", s.revoked_at AS "revokedAt",
            a.id AS "adminId", a.is_active AS "isActive"
       FROM super_admin_sessions s JOIN super_admins a ON a.id = s.super_admin_id
      WHERE s.token_hash = $1 LIMIT 1`,
    [tokenHash],
  )
  return rows[0] || null
}

export const revokeAdminSession = (tokenHash) =>
  query(`UPDATE super_admin_sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL`, [tokenHash])

export const revokeAllAdminSessions = (adminId, run = query) =>
  run(`UPDATE super_admin_sessions SET revoked_at = now() WHERE super_admin_id = $1 AND revoked_at IS NULL`, [adminId])

export const updateAdminProfile = async (id, { name, phone, designation, image }) =>
  (await query(`UPDATE super_admins SET full_name=$2, phone=NULLIF($3,''), designation=NULLIF($4,''), image_url=COALESCE($5,image_url) WHERE id=$1 RETURNING ${ADMIN_COLS}`, [id, name, phone, designation, image ?? null])).rows[0]

export const updateAdminPassword = (id, hash, run = query) => run(`UPDATE super_admins SET password_hash=$2 WHERE id=$1`, [id, hash])

export const emailTaken = async (email, exceptId) =>
  (await query(`SELECT 1 FROM super_admins WHERE lower(email)=lower($1) AND id <> $2 LIMIT 1`, [email, exceptId])).rowCount > 0

export const saveEmailOtp = ({ adminId, newEmail, codeHash, expiresAt }) =>
  query(
    `INSERT INTO super_admin_email_otps (super_admin_id, new_email, code_hash, expires_at) VALUES ($1,$2,$3,$4)
     ON CONFLICT (super_admin_id) DO UPDATE SET new_email=$2, code_hash=$3, expires_at=$4, attempts=0, created_at=now()`,
    [adminId, newEmail, codeHash, expiresAt],
  )

export const findEmailOtp = async (adminId) =>
  (await query(`SELECT new_email AS "newEmail", code_hash AS "codeHash", attempts, expires_at AS "expiresAt" FROM super_admin_email_otps WHERE super_admin_id=$1`, [adminId])).rows[0] || null

export const bumpEmailOtpAttempts = (adminId) => query(`UPDATE super_admin_email_otps SET attempts = attempts + 1 WHERE super_admin_id=$1`, [adminId])
export const deleteEmailOtp = (adminId) => query(`DELETE FROM super_admin_email_otps WHERE super_admin_id=$1`, [adminId])
export const setAdminEmail = (id, email) => query(`UPDATE super_admins SET email=$2 WHERE id=$1`, [id, email])

// ---- Companies -------------------------------------------------------------------------

// Company ID = <company code>-CMP-00001 (e.g. ACM-CMP-00001) and Company Admin ID = <code>-ADM-00001, the same
// CCC-PPP-NNNNN format as every other record. The 3-letter code comes from the company name and never changes.
const TENANTS = 'tenants'
const REF_SQL = 't.display_id'
const companyLookupColumn = (id) => id.includes('-CMP-') ? REF_SQL : 't.id'

// Company Admin = the tenant's oldest b2b_admin user (role_id 3).
const COMPANY_SELECT = `
  SELECT t.id, ${REF_SQL} AS ref, t.name, t.industry, t.description, t.logo_url AS "logoUrl",
         t.country, t.state, t.city, t.address, t.default_currency AS currency, t.status,
         t.blocked_reason AS "blockedReason", t.created_at AS "createdAt",
         a.id AS "adminId", a.display_id AS "adminRef", a.full_name AS "adminName", a.email AS "adminEmail", a.phone AS "adminPhone",
         a.designation AS "adminDesignation", a.image_url AS "adminImage", a.password_set AS "passwordSet"
    FROM ${TENANTS} t
    LEFT JOIN LATERAL (
      SELECT u.* FROM users u WHERE u.tenant_id = t.id AND u.role_id = 3 ORDER BY u.created_at ASC, u.id ASC LIMIT 1
    ) a ON true`

export function mapCompany(r) {
  if (!r) return null
  const { adminId, adminRef, adminName, adminEmail, adminPhone, adminDesignation, adminImage, passwordSet, ...company } = r
  return {
    ...company,
    logoUrl: normalizeImageUrl(company.logoUrl),
    industry: company.industry || '',
    description: company.description || '',
    country: company.country || '',
    state: company.state || '',
    city: company.city || '',
    address: company.address || '',
    admin: { id: adminId, ref: adminRef || null, name: adminName, email: adminEmail, phone: adminPhone || '', designation: adminDesignation || '', image: normalizeImageUrl(adminImage) },
    passwordSet: Boolean(adminId) && passwordSet === true,
  }
}

export async function getCompany(id, run = query) {
  const { rows } = await run(`${COMPANY_SELECT} WHERE ${companyLookupColumn(id)} = $1`, [id])
  return mapCompany(rows[0])
}

export async function listCompanies({ q, status, industry, country, from, to, limit, offset }) {
  const where = []
  const params = []
  const add = (sql, v) => { params.push(v); where.push(sql.replaceAll('?', `$${params.length}`)) }
  const like = `(t.name ILIKE ? OR a.full_name ILIKE ? OR a.email ILIKE ? OR t.city ILIKE ? OR ${REF_SQL} ILIKE ? OR a.display_id ILIKE ?)`
  if (q) add(like, `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`)
  if (industry) add('t.industry = ?', industry)
  if (country) add('t.country = ?', country)
  if (from) add('t.created_at::date >= ?', from)
  if (to) add('t.created_at::date <= ?', to)
  const base = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const statusSql = status ? `${base ? `${base} AND` : 'WHERE'} t.status = $${params.length + 1}` : base

  const [list, counts] = await Promise.all([
    query(`${COMPANY_SELECT} ${statusSql} ORDER BY t.created_at DESC LIMIT ${Number(limit)} OFFSET ${Number(offset)}`, status ? [...params, status] : params),
    query(`SELECT t.status, count(*)::int AS n FROM ${TENANTS} t LEFT JOIN LATERAL (SELECT u.* FROM users u WHERE u.tenant_id = t.id AND u.role_id = 3 ORDER BY u.created_at ASC, u.id ASC LIMIT 1) a ON true ${base} GROUP BY t.status`, params),
  ])
  const by = Object.fromEntries(counts.rows.map((c) => [c.status, c.n]))
  const stats = { active: by.active || 0, blocked: by.blocked || 0 }
  stats.all = stats.active + stats.blocked
  return { items: list.rows.map(mapCompany), stats, total: status ? stats[status] : stats.all }
}

export async function nameExists(run, name, exceptId = null) {
  const { rowCount } = await run(
    `SELECT 1 FROM tenants WHERE lower(regexp_replace(btrim(name), '\\s+', ' ', 'g')) = lower(regexp_replace(btrim($1), '\\s+', ' ', 'g'))
       AND ($2::uuid IS NULL OR id <> $2) LIMIT 1`,
    [name, exceptId],
  )
  return rowCount > 0
}

export async function logAudit(run, tenantId, action, actorRole, notes = '', meta = {}) {
  await run(`INSERT INTO tenant_audit_log (tenant_id, action, actor_role, notes, meta) VALUES ($1,$2,$3,$4,$5)`, [tenantId, action, actorRole, notes, meta])
}

export async function listHistory(id) {
  const { rows } = await query(
    `SELECT h.id::text, h.created_at AS "at", h.action, h.actor_role AS "by", COALESCE(h.notes, '') AS notes
       FROM tenant_audit_log h
       JOIN tenants t ON t.id = h.tenant_id
      WHERE ${companyLookupColumn(id)} = $1
      ORDER BY h.created_at DESC, h.id DESC LIMIT 500`,
    [id],
  )
  return rows
}

export async function dashboard() {
  const [totals, recent] = await Promise.all([
    query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE status='active')::int AS active,
                  count(*) FILTER (WHERE status='blocked')::int AS blocked,
                  count(*) FILTER (WHERE created_at >= date_trunc('month', now()))::int AS "newThisMonth" FROM tenants`),
    query(`${COMPANY_SELECT} ORDER BY t.created_at DESC LIMIT 6`),
  ])
  return { ...totals.rows[0], recent: recent.rows.map(mapCompany) }
}

// ---- Set-password invites ----------------------------------------------------------------

export const expireOpenInvites = (run, userId) =>
  run(`UPDATE password_resets SET used_at = now() WHERE user_id = $1 AND purpose = 'invite' AND used_at IS NULL`, [userId])

export const createInvite = (run, { userId, tenantId, tokenHash, expiresAt }) =>
  run(`INSERT INTO password_resets (user_id, tenant_id, token_hash, expires_at, purpose) VALUES ($1,$2,$3,$4::timestamptz,'invite')`, [userId, tenantId, tokenHash, expiresAt])

export async function findInvite(tokenHash, run = query) {
  const { rows } = await run(
    `SELECT pr.id, pr.user_id AS "userId", pr.tenant_id AS "tenantId", u.email, t.name AS "companyName"
       FROM password_resets pr JOIN users u ON u.id = pr.user_id JOIN tenants t ON t.id = pr.tenant_id
      WHERE pr.token_hash = $1 AND pr.purpose = 'invite' AND pr.used_at IS NULL AND pr.expires_at > now() LIMIT 1`,
    [tokenHash],
  )
  return rows[0] || null
}
