import { query } from '../../config/db.js'

const SELECT = `
  SELECT r.id, 'REQ-' || upper(left(r.id::text, 6)) AS ref, r.user_id AS "userId", r.status, r.fields, r.email_verified AS "emailVerified", r.reject_reason AS "rejectReason",
         r.created_at AS "submittedAt", r.decided_at AS "decidedAt",
         t.id AS "companyId", t.name AS "companyName", u.full_name AS "adminName", u.email AS "adminEmail"
    FROM profile_change_requests r
    JOIN tenants t ON t.id = r.tenant_id
    JOIN users u ON u.id = r.user_id`

export async function listRequests({ status, q, from, to, limit, offset }) {
  const where = []; const p = []
  if (status) { p.push(status); where.push(`r.status = $${p.length}`) }
  if (q) { p.push(`%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`); where.push(`(t.name ILIKE $${p.length} OR u.full_name ILIKE $${p.length} OR r.id::text ILIKE $${p.length})`) }
  if (from) { p.push(from); where.push(`r.created_at::date >= $${p.length}::date`) }
  if (to) { p.push(to); where.push(`r.created_at::date <= $${p.length}::date`) }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const [rows, count] = await Promise.all([
    query(`${SELECT} ${w} ORDER BY r.created_at DESC LIMIT ${Number(limit)} OFFSET ${Number(offset)}`, p),
    query(`SELECT count(*)::int AS n FROM profile_change_requests r JOIN tenants t ON t.id=r.tenant_id JOIN users u ON u.id=r.user_id ${w}`, p),
  ])
  return { rows: rows.rows, total: count.rows[0].n }
}

export async function requestCounts() {
  const { rows } = await query(`SELECT status, count(*)::int AS n FROM profile_change_requests GROUP BY status`)
  const c = { pending: 0, approved: 0, rejected: 0, cancelled: 0 }
  for (const r of rows) c[r.status] = r.n
  return c
}

export async function getRequest(id, run = query) {
  const { rows } = await run(`${SELECT} WHERE r.id = $1`, [id])
  return rows[0] || null
}
