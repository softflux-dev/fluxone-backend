import { normalizeImageUrl } from '../../utils/uploadUrl.util.js'
import { query } from '../../config/db.js'

const SELECT = `
  SELECT r.id, 'REQ-' || upper(left(r.id::text, 6)) AS ref, r.user_id AS "userId", r.status, r.fields, r.email_verified AS "emailVerified", r.reject_reason AS "rejectReason",
         r.created_at AS "submittedAt", r.decided_at AS "decidedAt",
         t.id AS "companyId", t.display_id AS "companyRef", t.name AS "companyName", t.logo_url AS "companyLogoUrl", u.full_name AS "adminName", u.email AS "adminEmail", u.image_url AS "adminImage"
    FROM profile_change_requests r
    JOIN tenants t ON t.id = r.tenant_id
    JOIN users u ON u.id = r.user_id`

export async function listRequests({ status, q, field, from, to, limit, offset }) {
  const where = []; const p = []
  if (status) { p.push(status); where.push(`r.status = $${p.length}`) }
  if (field) {
    p.push(field)
    where.push(`jsonb_exists(r.fields, $${p.length})`)
  }
  if (q) {
    p.push(`%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`)
    const search = `$${p.length}`
    where.push(`(t.name ILIKE ${search} OR u.full_name ILIKE ${search} OR r.id::text ILIKE ${search}
      OR EXISTS (SELECT 1 FROM web_record_identifiers w WHERE w.record_id = r.id AND w.display_id ILIKE ${search}))`)
  }
  if (from) { p.push(from); where.push(`r.created_at::date >= $${p.length}::date`) }
  if (to) { p.push(to); where.push(`r.created_at::date <= $${p.length}::date`) }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const [rows, count] = await Promise.all([
    query(`${SELECT} ${w} ORDER BY r.created_at DESC LIMIT ${Number(limit)} OFFSET ${Number(offset)}`, p),
    query(`SELECT count(*)::int AS n FROM profile_change_requests r JOIN tenants t ON t.id=r.tenant_id JOIN users u ON u.id=r.user_id ${w}`, p),
  ])
  return { rows: rows.rows.map(mapRequest), total: count.rows[0].n }
}

export async function requestCounts() {
  const { rows } = await query(`SELECT status, count(*)::int AS n FROM profile_change_requests GROUP BY status`)
  const c = { pending: 0, approved: 0, rejected: 0, cancelled: 0 }
  for (const r of rows) c[r.status] = r.n
  return c
}

function mapRequest(row) {
  return { ...row, companyLogoUrl: normalizeImageUrl(row.companyLogoUrl), adminImage: normalizeImageUrl(row.adminImage) }
}

export async function getRequest(id, run = query) {
  const { rows } = await run(`${SELECT} WHERE r.id = $1`, [id])
  return rows[0] ? mapRequest(rows[0]) : null
}
