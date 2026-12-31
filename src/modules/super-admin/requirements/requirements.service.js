// Requirement notes for a company (Flow 8 addition). Super Admin only; never shown to the Company Admin.
// An entry = type + title + notes (sanitised HTML) + its own files. Pasted images in the notes are stored as
// separate files of the entry and the notes point at them. Every add, edit, upload and delete is logged to the
// company's history.
import path from 'path'
import sanitizeHtml from 'sanitize-html'
import { query, withTransaction } from '../../../config/db.js'
import { httpError } from '../billing/billing.service.js'
import * as m from '../superAdmin.model.js'

// Company history (the History tab). Notes say who did what, in plain words.
const history = (client, tenantId, actor, notes) => m.logAudit((sql, params) => client.query(sql, params), tenantId, 'Requirement', 'super_admin', `${actor || 'Super Admin'}: ${notes}`)

export const REQ_TYPES = ['general', 'ui_explanation', 'design', 'technical']
export const REQ_TYPE_LABEL = {
  general: 'General Requirement',
  ui_explanation: 'UI Explanation',
  design: 'Design Requirement',
  technical: 'Technical Requirement',
}
export const REQ_FILE_MAX_BYTES = 10 * 1024 * 1024
export const REQ_NOTES_MAX_CHARS = 2_000_000
const MB = (bytes) => (bytes / (1024 * 1024)).toFixed(1)

// Any file type is accepted except programs and scripts, which could run on a PC.
const BLOCKED_EXT = new Set(['exe', 'msi', 'bat', 'cmd', 'com', 'scr', 'ps1', 'sh', 'jar', 'dll', 'vbs', 'apk', 'app', 'dmg', 'pkg'])
const MIME_BY_EXT = {
  pdf: 'application/pdf',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', mov: 'video/quicktime',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4',
  txt: 'text/plain', csv: 'text/csv', md: 'text/markdown', json: 'application/json',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip', fig: 'application/octet-stream', sketch: 'application/octet-stream', psd: 'image/vnd.adobe.photoshop',
  ai: 'application/postscript', xd: 'application/octet-stream',
}
// Shown inline in the browser. Everything else (and anything that could run script, such as SVG or HTML) downloads.
const INLINE_MIME = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'video/mp4', 'video/webm', 'video/ogg', 'video/quicktime', 'audio/mpeg', 'audio/wav', 'audio/mp4'])
const PASTE_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }

export const isInlineMime = (mime) => INLINE_MIME.has(mime)

// ─── Notes ───
const NOTE_TAGS = ['h1', 'h2', 'h3', 'h4', 'p', 'br', 'hr', 'strong', 'b', 'em', 'i', 'u', 's', 'ul', 'ol', 'li', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'img', 'blockquote', 'code', 'pre']

// Keeps only the formatting the editor offers. Pasted images arrive as data: URLs and are moved to files on save.
export function sanitizeNotes(html) {
  return sanitizeHtml(String(html || '').slice(0, REQ_NOTES_MAX_CHARS), {
    allowedTags: NOTE_TAGS,
    allowedAttributes: { a: ['href', 'target', 'rel'], img: ['src', 'alt', 'width', 'height'], th: ['colspan', 'rowspan'], td: ['colspan', 'rowspan'] },
    allowedSchemes: ['http', 'https', 'mailto'],
    allowedSchemesByTag: { img: ['data'] },
    allowProtocolRelative: false,
    transformTags: { a: (tag, attribs) => ({ tagName: 'a', attribs: { ...attribs, target: '_blank', rel: 'noopener noreferrer' } }) },
  })
}

// True when the notes hold text or an image. Empty formatting such as "<p></p>" does not count.
export function notesHaveContent(html) {
  if (/<img\b/i.test(html)) return true
  const text = sanitizeHtml(html, { allowedTags: [], allowedAttributes: {} }).replace(/&nbsp;/g, ' ').trim()
  return text.length > 0
}

// ─── Files ───
// Checks one file. Returns { ok, name, mime, buf } or { ok: false, name, reason }. Other files are not affected.
export function checkFile(file) {
  const name = path.basename(String(file?.name || '')).replace(/[\u0000-\u001f]/g, '').trim().slice(0, 200)
  if (!name) return { ok: false, name: '', reason: 'The file has no name.' }
  const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : ''
  if (BLOCKED_EXT.has(ext)) return { ok: false, name, reason: 'Programs and scripts (.exe, .bat, .sh and similar) are not allowed.' }
  let buf
  try {
    buf = Buffer.from(String(file.contentBase64 || ''), 'base64')
  } catch {
    return { ok: false, name, reason: 'The file could not be read.' }
  }
  if (buf.length === 0) return { ok: false, name, reason: 'The file is empty.' }
  if (buf.length > REQ_FILE_MAX_BYTES) return { ok: false, name, reason: `The file is ${MB(buf.length)} MB. The limit is 10 MB.` }
  return { ok: true, name, mime: MIME_BY_EXT[ext] || 'application/octet-stream', buf }
}

export const fileUrl = (tenantId, fileId) => `/api/super-admin/companies/${tenantId}/requirements/files/${fileId}`

async function storeFile(client, { requirementId, tenantId, name, mime, buf, actor }) {
  const { rows: [f] } = await client.query(
    `INSERT INTO company_requirement_files (requirement_id, tenant_id, file_name, mime_type, size_bytes, content, uploaded_by, uploaded_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7, clock_timestamp()) RETURNING id::text, file_name, mime_type, size_bytes, uploaded_at`,
    [requirementId, tenantId, name, mime, buf.length, buf, actor || ''],
  )
  return f
}

// Stores the valid files and reports the rejected ones with their reasons.
async function storeFiles(client, { requirementId, tenantId, files, actor }) {
  const stored = []
  const skipped = []
  for (const file of files || []) {
    const c = checkFile(file)
    if (!c.ok) { skipped.push({ name: c.name, reason: c.reason }); continue }
    const f = await storeFile(client, { requirementId, tenantId, name: c.name, mime: c.mime, buf: c.buf, actor })
    await history(client, tenantId, actor, `file "${c.name}" uploaded`)
    stored.push(f)
  }
  return { stored, skipped }
}

// Moves pasted images (data: URLs) out of the notes and into files of the entry. Returns the new notes.
async function extractPastedImages(client, { requirementId, tenantId, html, actor }) {
  const re = /<img\b[^>]*?\bsrc="data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)"[^>]*>/gi
  const jobs = [...html.matchAll(re)]
  let out = html
  let n = 0
  for (const match of jobs) {
    const mime = match[1].toLowerCase()
    const buf = Buffer.from(match[2], 'base64')
    if (buf.length > REQ_FILE_MAX_BYTES) throw httpError(422, `A pasted image is ${MB(buf.length)} MB. The limit is 10 MB.`)
    n += 1
    const name = `pasted-image-${n}.${PASTE_EXT[mime]}`
    const f = await storeFile(client, { requirementId, tenantId, name, mime, buf, actor })
    await history(client, tenantId, actor, `file "${name}" uploaded (pasted image)`)
    out = out.replace(match[0], match[0].replace(/src="[^"]*"/i, `src="${fileUrl(tenantId, f.id)}"`))
  }
  return out
}

// Removes any image src that is not one of this app's requirement files (after extraction).
function finalNotes(html) {
  return sanitizeHtml(html, {
    allowedTags: NOTE_TAGS,
    allowedAttributes: { a: ['href', 'target', 'rel'], img: ['src', 'alt', 'width', 'height'], th: ['colspan', 'rowspan'], td: ['colspan', 'rowspan'] },
    allowedSchemes: ['http', 'https', 'mailto'],
    allowedSchemesByTag: { img: [] },
    allowProtocolRelative: false,
    transformTags: { a: (tag, attribs) => ({ tagName: 'a', attribs: { ...attribs, target: '_blank', rel: 'noopener noreferrer' } }) },
  })
}

const cleanTitle = (t) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 200)
const validType = (t) => {
  if (!REQ_TYPES.includes(t)) throw httpError(422, 'Choose a type: General Requirement, UI Explanation, Design Requirement or Technical Requirement.')
  return t
}

// Adds an entry. Used by Add Company (same transaction as the company and its licence) and by the Requirements tab.
export async function createRequirementIn(client, tenantId, input, actor) {
  const type = validType(input.type)
  const title = cleanTitle(input.title)
  const notes = sanitizeNotes(input.notes || '')
  const hasNotes = notesHaveContent(notes)
  const checked = (input.files || []).map(checkFile)
  const validCount = checked.filter((c) => c.ok).length
  if (!hasNotes && validCount === 0) {
    const why = checked.filter((c) => !c.ok).map((c) => ` ${c.name}: ${c.reason}`).join('')
    throw httpError(422, `Add notes or at least one file.${why}`)
  }
  const { rows: [r] } = await client.query(
    `INSERT INTO company_requirements (tenant_id, type, title, notes_html, created_by) VALUES ($1,$2,$3,'',$4) RETURNING id::text`,
    [tenantId, type, title, actor || ''],
  )
  const stored = await storeFiles(client, { requirementId: r.id, tenantId, files: input.files, actor })
  const withImages = await extractPastedImages(client, { requirementId: r.id, tenantId, html: notes, actor })
  await client.query(`UPDATE company_requirements SET notes_html = $2 WHERE id = $1`, [r.id, finalNotes(withImages)])
  await history(client, tenantId, actor, `${REQ_TYPE_LABEL[type]} "${title || 'untitled'}" added`)
  return { id: r.id, skippedFiles: stored.skipped }
}

// Adds an entry in its own transaction (the Requirements tab).
export function createRequirement(tenantId, input, actor) {
  return withTransaction((client) => createRequirementIn(client, tenantId, input, actor))
}

// Entries for a company, newest first, with their files. Filters: type, date range (UTC day), text in notes, title or file names.
export async function listRequirements(tenantId, { type, from, to, q } = {}) {
  const where = ['r.tenant_id = $1']
  const params = [tenantId]
  if (type) { params.push(type); where.push(`r.type = $${params.length}`) }
  if (from) { params.push(from); where.push(`(r.created_at AT TIME ZONE 'UTC')::date >= $${params.length}::date`) }
  if (to) { params.push(to); where.push(`(r.created_at AT TIME ZONE 'UTC')::date <= $${params.length}::date`) }
  if (q) {
    params.push(`%${String(q).replace(/[\\%_]/g, (c) => `\\${c}`)}%`)
    const p = `$${params.length}`
    where.push(`(regexp_replace(r.notes_html, '<[^>]*>', ' ', 'g') ILIKE ${p} OR r.title ILIKE ${p} OR EXISTS (SELECT 1 FROM company_requirement_files f WHERE f.requirement_id = r.id AND f.file_name ILIKE ${p}))`)
  }
  const { rows: entries } = await query(
    `SELECT r.id::text, r.type, r.title, r.notes_html AS notes, r.created_by AS "createdBy", r.created_at AS "createdAt",
            r.edited_by AS "editedBy", r.edited_at AS "editedAt"
     FROM company_requirements r WHERE ${where.join(' AND ')} ORDER BY r.created_at DESC, r.id DESC`,
    params,
  )
  if (!entries.length) return []
  const { rows: files } = await query(
    `SELECT f.id::text, f.requirement_id::text AS "requirementId", f.file_name AS name, f.mime_type AS mime, f.size_bytes AS size,
            f.uploaded_by AS "uploadedBy", f.uploaded_at AS "uploadedAt"
     FROM company_requirement_files f WHERE f.tenant_id = $1 AND f.requirement_id = ANY($2::uuid[]) ORDER BY f.uploaded_at, f.id`,
    [tenantId, entries.map((e) => e.id)],
  )
  return entries.map((e) => ({
    ...e,
    typeLabel: REQ_TYPE_LABEL[e.type],
    files: files.filter((f) => f.requirementId === e.id).map((f) => ({ ...f, url: fileUrl(tenantId, f.id), inline: isInlineMime(f.mime) })),
  }))
}

async function loadEntry(client, tenantId, id) {
  const { rows: [r] } = await client.query(`SELECT * FROM company_requirements WHERE id = $1 AND tenant_id = $2 FOR UPDATE`, [id, tenantId])
  if (!r) throw httpError(404, 'Requirement not found.')
  return r
}

// Edits an entry. The creation time and author never change. Edited time and editor are set.
export async function updateRequirement(tenantId, id, input, actor) {
  return withTransaction(async (client) => {
    const before = await loadEntry(client, tenantId, id)
    const type = validType(input.type ?? before.type)
    const title = cleanTitle(input.title ?? before.title)
    const notes = sanitizeNotes(input.notes ?? before.notes_html)
    const { rows: [{ n }] } = await client.query(`SELECT count(*)::int AS n FROM company_requirement_files WHERE requirement_id = $1`, [id])
    if (!notesHaveContent(notes) && n === 0) throw httpError(422, 'Add notes or at least one file.')
    const withImages = await extractPastedImages(client, { requirementId: id, tenantId, html: notes, actor })
    const finalHtml = finalNotes(withImages)
    const changed = []
    if (type !== before.type) changed.push('type')
    if (title !== before.title) changed.push('title')
    if (finalHtml !== before.notes_html) changed.push('notes')
    await client.query(
      `UPDATE company_requirements SET type = $2, title = $3, notes_html = $4, edited_by = $5, edited_at = now() WHERE id = $1`,
      [id, type, title, finalHtml, actor || ''],
    )
    if (changed.length) await history(client, tenantId, actor, `${REQ_TYPE_LABEL[type]} "${title || 'untitled'}" edited (${changed.join(', ')})`)
    return { id, changed }
  })
}

// Adds files to an existing entry, later on. Each file gets its own upload time and uploader.
export async function addRequirementFiles(tenantId, id, files, actor) {
  return withTransaction(async (client) => {
    await loadEntry(client, tenantId, id)
    const stored = await storeFiles(client, { requirementId: id, tenantId, files, actor })
    return { added: stored.stored.length, skippedFiles: stored.skipped }
  })
}

export async function deleteRequirementFile(tenantId, id, fileId, actor) {
  return withTransaction(async (client) => {
    await loadEntry(client, tenantId, id)
    const { rows: [f] } = await client.query(
      `DELETE FROM company_requirement_files WHERE id = $1 AND requirement_id = $2 AND tenant_id = $3 RETURNING file_name`,
      [fileId, id, tenantId],
    )
    if (!f) throw httpError(404, 'File not found.')
    await history(client, tenantId, actor, `file "${f.file_name}" deleted`)
    return { deleted: true }
  })
}

export async function deleteRequirement(tenantId, id, actor) {
  return withTransaction(async (client) => {
    const r = await loadEntry(client, tenantId, id)
    const { rows: [{ n }] } = await client.query(`SELECT count(*)::int AS n FROM company_requirement_files WHERE requirement_id = $1`, [id])
    await client.query(`DELETE FROM company_requirements WHERE id = $1`, [id])
    await history(client, tenantId, actor, `${REQ_TYPE_LABEL[r.type]} "${r.title || 'untitled'}" deleted with ${n} file(s)`)
    return { deleted: true }
  })
}

// One file, only if it belongs to the company in the URL.
export async function requirementFile(tenantId, fileId) {
  const { rows: [f] } = await query(
    `SELECT id::text, file_name, mime_type, size_bytes, content FROM company_requirement_files WHERE id = $1 AND tenant_id = $2`,
    [fileId, tenantId],
  )
  if (!f) throw httpError(404, 'File not found.')
  return f
}

export async function companyForRequirements(companyId) {
  const company = await m.getCompany(companyId)
  if (!company) throw httpError(404, 'Company not found.')
  return company
}
