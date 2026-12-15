// Company Admin side of change requests (mounted under /api/admin/profile-requests).
import { withTransaction, query } from '../../config/db.js'
import { resolveUploadUrl } from '../../utils/uploadUrl.util.js'
import { fail, failFromError, success } from '../../utils/response.util.js'
import { assertIdentityAvailable } from '../../utils/identity.util.js'
import * as m from './superAdmin.model.js'
import * as r from './requests.model.js'
import { pushCounts } from './requests.controller.js'
import { sendNewChangeRequestEmail } from '../../mail/mail.service.js'

const httpError = (status, message) => Object.assign(new Error(message), { status })
const LABEL = { name: 'Name', email: 'Email', phone: 'Phone Number', designation: 'Designation', image: 'Profile Image' }
const CURRENT = { name: 'full_name', email: 'email', phone: 'phone', designation: 'designation', image: 'image_url' }

// Tell every active Super Admin by email (the badge in the portal covers people who are signed in).
function notifySuperAdmins(request) {
  const base = (process.env.SUPER_ADMIN_PORTAL_URL || '').trim().replace(/\/$/, '')
  query(`SELECT email FROM super_admins WHERE is_active`)
    .then(({ rows }) => rows.length && sendNewChangeRequestEmail({
      toEmails: rows.map((x) => x.email), companyName: request.companyName, adminName: request.adminName, requestRef: request.ref,
      fields: Object.keys(request.fields).map((k) => LABEL[k]), link: base ? `${base}/requests` : '',
    }))
    .catch((e) => console.error('[requests] super admin email failed:', e?.message))
}

export async function submit(req, res) {
  const { fields } = req.validated.body
  try {
    const id = await withTransaction(async (client) => {
      const run = (sql, params) => client.query(sql, params)
      const cur = (await run(`SELECT full_name, email, phone, designation, image_url FROM users WHERE id=$1 FOR UPDATE`, [req.user.id])).rows[0]
      const stored = {}
      for (const [k, v] of Object.entries(fields)) {
        const from = cur[CURRENT[k]] || ''
        if (v.to.trim() === from.trim()) continue
        stored[k] = { from, to: v.to.trim(), reason: v.reason.trim() }
      }
      if (!Object.keys(stored).length) throw httpError(422, 'Nothing to change. The new values match your current details.')
      if (stored.email) await assertIdentityAvailable(run, { loginId: stored.email.to, contactEmail: stored.email.to, excludeUserId: req.user.id })
      const dup = await run(`SELECT 1 FROM profile_change_requests WHERE user_id=$1 AND status='pending'`, [req.user.id])
      if (dup.rows.length) throw httpError(409, 'You already have a request waiting for review. Cancel it to submit a new one.')
      const ins = await run(`INSERT INTO profile_change_requests (tenant_id, user_id, fields) VALUES ($1,$2,$3) RETURNING id`, [req.tenantId, req.user.id, stored])
      await m.logAudit(run, req.tenantId, 'Change Request Submitted', 'company_admin', `Requested: ${Object.keys(stored).map((k) => LABEL[k]).join(', ')}.`)
      return ins.rows[0].id
    })
    pushCounts()
    const created = await r.getRequest(id)
    notifySuperAdmins(created)
    return success(res, created, 201)
  } catch (err) {
    return failFromError(res, err, 'Could not submit the request')
  }
}

// Step 1 of an image change: store the picture and return its URL; step 2 submits it as the `image` field.
export async function uploadImage(req, res) {
  const url = resolveUploadUrl(req.file, req)
  return url ? success(res, { url }) : fail(res, 'Choose a JPEG, PNG or WebP image.', 422)
}

export async function mine(req, res) {
  const cur = (await query(`SELECT full_name AS name, email, COALESCE(phone,'') AS phone, COALESCE(designation,'') AS designation, image_url AS image FROM users WHERE id=$1`, [req.user.id])).rows[0]
  const { rows } = await query(
    `SELECT id, status, fields, reject_reason AS "rejectReason", created_at AS "submittedAt", decided_at AS "decidedAt"
       FROM profile_change_requests WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50`, [req.user.id])
  return success(res, { current: cur, requests: rows })
}

export async function cancel(req, res) {
  try {
    await withTransaction(async (client) => {
      const run = (sql, params) => client.query(sql, params)
      const { rows } = await run(`UPDATE profile_change_requests SET status='cancelled', decided_at=now() WHERE id=$1 AND user_id=$2 AND status='pending' RETURNING id`, [req.validated.params.id, req.user.id])
      if (!rows[0]) throw httpError(404, 'No pending request found to cancel.')
      await m.logAudit(run, req.tenantId, 'Change Request Cancelled', 'company_admin', 'Cancelled by the Company Admin.')
    })
    pushCounts()
    return success(res, { cancelled: true })
  } catch (err) {
    return failFromError(res, err, 'Could not cancel the request')
  }
}
