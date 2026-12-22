import { withTransaction } from '../../config/db.js'
import { fail, failFromError, success } from '../../utils/response.util.js'
import { assertIdentityAvailable } from '../../utils/identity.util.js'
import { buildPaginationMeta, parsePagination } from '../../utils/pagination.util.js'
import { revokeAllForUser } from '../auth/auth_sessions.model.js'
import { sendAdminDetailsUpdatedEmail, sendAdminEmailChangedEmails, sendChangeRejectedEmail } from '../../mail/mail.service.js'
import { createNotification } from '../notifications/notifications.model.js'
import * as m from './superAdmin.model.js'
import * as r from './requests.model.js'
import { addClient, broadcast } from './events.hub.js'

const httpError = (status, message) => Object.assign(new Error(message), { status })
const COLUMN = { name: 'full_name', phone: 'phone', designation: 'designation', image: 'image_url' }
const LABEL = { name: 'Name', email: 'Email', phone: 'Phone Number', designation: 'Designation', image: 'Profile Image' }
const quiet = (p) => p.catch((e) => console.error('[requests] background task failed:', e?.message))
// In-app notification for the Company Admin (shown in their portal's bell, next to the email).
const notifyAdmin = (after, approved) => quiet(createNotification(after.companyId, {
  recipientUserId: after.userId,
  type: approved ? 'change_request_approved' : 'change_request_rejected',
  title: approved ? 'Change request approved' : 'Change request not approved',
  body: approved ? `Your change request ${after.ref} was approved and your details were updated.` : `Your change request ${after.ref} was not approved. Reason: ${after.rejectReason}`,
  linkPath: '/admin/profile',
  entityType: 'profile_change_request',
  entityId: after.id,
}))
export const pushCounts = () => quiet(r.requestCounts().then((c) => broadcast('requests', c)))

export async function listRequests(req, res) {
  const { status, q, field, from, to } = req.validated.query
  const { page, limit, offset } = parsePagination(req.validated.query)
  const [{ rows, total }, counts] = await Promise.all([r.listRequests({ status, q, field, from, to, limit, offset }), r.requestCounts()])
  return success(res, { items: rows, counts, pagination: buildPaginationMeta({ page, limit, total }) })
}

export async function requestDetail(req, res) {
  const row = await r.getRequest(req.validated.params.id)
  return row ? success(res, row) : fail(res, 'Request not found', 404)
}

export async function approveRequest(req, res) {
  const { id } = req.validated.params
  try {
    let done
    await withTransaction(async (client) => {
      const run = (sql, params) => client.query(sql, params)
      const { rows } = await run(`SELECT * FROM profile_change_requests WHERE id = $1 FOR UPDATE`, [id])
      const row = rows[0]
      if (!row) throw httpError(404, 'Request not found')
      if (row.status !== 'pending') throw httpError(409, `This request was already ${row.status}.`)
      const keys = Object.keys(row.fields)
      const to = (k) => row.fields[k].to
      if (keys.includes('email')) await assertIdentityAvailable(run, { loginId: to('email'), contactEmail: to('email'), excludeUserId: row.user_id })
      const cols = keys.filter((k) => COLUMN[k])
      const sets = cols.map((k, i) => `${COLUMN[k]} = NULLIF($${i + 2},'')`)
      const vals = cols.map(to)
      if (keys.includes('email')) { sets.push(`email = $${sets.length + 2}`); vals.push(to('email')) }
      const before = (await run(`SELECT email FROM users WHERE id = $1`, [row.user_id])).rows[0]
      await run(`UPDATE users SET ${sets.join(', ')} WHERE id = $1`, [row.user_id, ...vals])
      await run(`UPDATE profile_change_requests SET status='approved', decided_at=now() WHERE id=$1`, [id])
      await m.logAudit(run, row.tenant_id, 'Change Request Approved', 'super_admin', `Applied: ${keys.map((k) => LABEL[k]).join(', ')}.`)
      done = { row, keys, before }
    })
    const after = await r.getRequest(id)
    if (done.keys.includes('email')) {
      await revokeAllForUser(done.row.user_id, done.row.tenant_id)
      quiet(sendAdminEmailChangedEmails({ recipientName: after.adminName, companyName: after.companyName, oldEmail: done.before.email, newEmail: after.adminEmail, requestRef: after.ref }))
    } else {
      quiet(sendAdminDetailsUpdatedEmail({ toEmail: after.adminEmail, recipientName: after.adminName, companyName: after.companyName, changed: done.keys.map((k) => LABEL[k]), requestRef: after.ref }))
    }
    notifyAdmin(after, true)
    pushCounts()
    return success(res, after)
  } catch (err) {
    return failFromError(res, err, 'Could not approve the request')
  }
}

export async function rejectRequest(req, res) {
  const { id } = req.validated.params
  const { reason } = req.validated.body
  try {
    await withTransaction(async (client) => {
      const run = (sql, params) => client.query(sql, params)
      const { rows } = await run(`SELECT tenant_id, status FROM profile_change_requests WHERE id = $1 FOR UPDATE`, [id])
      if (!rows[0]) throw httpError(404, 'Request not found')
      if (rows[0].status !== 'pending') throw httpError(409, `This request was already ${rows[0].status}.`)
      await run(`UPDATE profile_change_requests SET status='rejected', reject_reason=$2, decided_at=now() WHERE id=$1`, [id, reason])
      await m.logAudit(run, rows[0].tenant_id, 'Change Request Rejected', 'super_admin', reason)
    })
    const after = await r.getRequest(id)
    quiet(sendChangeRejectedEmail({ toEmail: after.adminEmail, recipientName: after.adminName, companyName: after.companyName, requestRef: after.ref, reason }))
    notifyAdmin(after, false)
    pushCounts()
    return success(res, after)
  } catch (err) {
    return failFromError(res, err, 'Could not reject the request')
  }
}

// SSE: the portal reads this with fetch() because EventSource cannot send the Bearer header.
export async function events(req, res) {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
  res.flushHeaders()
  res.write(`event: requests\ndata: ${JSON.stringify(await r.requestCounts())}\n\n`)
  const beat = setInterval(() => res.write(': ping\n\n'), 25000)
  res.on('close', () => clearInterval(beat))
  addClient(res)
}
