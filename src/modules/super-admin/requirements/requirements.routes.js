// Requirement notes routes. Mounted under superAdminAuth, so every route here is Super Admin only.
import { Router } from 'express'
import { z } from 'zod'
import { asyncHandler } from '../../../middlewares/error.middleware.js'
import { success, fail } from '../../../utils/response.util.js'
import * as m from '../superAdmin.model.js'
import * as r from './requirements.service.js'

const router = Router({ mergeParams: true })
const h = asyncHandler

const fileList = z.array(z.object({ name: z.string().max(260), contentBase64: z.string() })).max(30).optional().default([])
const entryBody = z.object({
  type: z.enum(r.REQ_TYPES, { message: 'Choose a type.' }),
  title: z.string().max(200).optional().default(''),
  notes: z.string().max(r.REQ_NOTES_MAX_CHARS).optional().default(''),
  files: fileList,
})
const editBody = z.object({
  type: z.enum(r.REQ_TYPES).optional(),
  title: z.string().max(200).optional(),
  notes: z.string().max(r.REQ_NOTES_MAX_CHARS).optional(),
})
const filesBody = z.object({ files: fileList })
const listQuery = z.object({
  type: z.enum(r.REQ_TYPES).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  q: z.string().max(200).optional(),
})

const actorOf = async (req) => {
  const admin = await m.findAdminById(req.superAdmin.id)
  return admin?.name || admin?.email || 'Super Admin'
}

// Validation problems and service errors (with a status) are answered here; anything else goes to the error handler.
async function answer(res, work) {
  try {
    return await work()
  } catch (err) {
    if (err.status) return fail(res, err.message, err.status)
    throw err
  }
}

const parse = (schema, body) => {
  const result = schema.safeParse(body ?? {})
  if (!result.success) throw Object.assign(new Error(result.error.issues[0]?.message || 'Check the details.'), { status: 422 })
  return result.data
}

async function companyId(req) {
  const company = await r.companyForRequirements(req.params.companyId)
  return company.id
}

router.get('/:companyId/requirements', h(async (req, res) => answer(res, async () => {
  const id = await companyId(req)
  const q = parse(listQuery, req.query)
  return success(res, await r.listRequirements(id, q))
})))

router.post('/:companyId/requirements', h(async (req, res) => answer(res, async () => {
  const id = await companyId(req)
  const body = parse(entryBody, req.body)
  const actor = await actorOf(req)
  const out = await r.createRequirement(id, body, actor)
  return success(res, out, 201)
})))

router.patch('/:companyId/requirements/:id', h(async (req, res) => answer(res, async () => {
  const id = await companyId(req)
  const body = parse(editBody, req.body)
  return success(res, await r.updateRequirement(id, req.params.id, body, await actorOf(req)))
})))

router.delete('/:companyId/requirements/:id', h(async (req, res) => answer(res, async () => {
  const id = await companyId(req)
  return success(res, await r.deleteRequirement(id, req.params.id, await actorOf(req)))
})))

router.post('/:companyId/requirements/:id/files', h(async (req, res) => answer(res, async () => {
  const id = await companyId(req)
  const body = parse(filesBody, req.body)
  if (!body.files.length) throw Object.assign(new Error('Choose at least one file.'), { status: 422 })
  return success(res, await r.addRequirementFiles(id, req.params.id, body.files, await actorOf(req)), 201)
})))

router.delete('/:companyId/requirements/:id/files/:fileId', h(async (req, res) => answer(res, async () => {
  const id = await companyId(req)
  return success(res, await r.deleteRequirementFile(id, req.params.id, req.params.fileId, await actorOf(req)))
})))

// Streams one file. Video and audio support byte ranges so they can be played and skipped through.
router.get('/:companyId/requirements/files/:fileId', h(async (req, res) => answer(res, async () => {
  const id = await companyId(req)
  const f = await r.requirementFile(id, req.params.fileId)
  const inline = req.query.download !== '1' && r.isInlineMime(f.mime_type)
  const size = f.content.length
  res.set({
    'Content-Type': f.mime_type,
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.file_name)}`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
    'Accept-Ranges': 'bytes',
  })
  const header = req.headers.range && /^(video|audio)\//.test(f.mime_type) ? /^bytes=(\d*)-(\d*)$/.exec(req.headers.range) : null
  if (header) {
    // "bytes=a-b", "bytes=a-" (from a to the end) or "bytes=-n" (the last n bytes)
    const [, from, to] = header
    let start, end
    if (from === '' && to === '') start = NaN
    else if (from === '') { start = Math.max(0, size - Number(to)); end = size - 1 }
    else { start = Number(from); end = to === '' ? size - 1 : Math.min(Number(to), size - 1) }
    if (Number.isNaN(start) || start > end || start >= size) {
      res.set('Content-Range', `bytes */${size}`)
      return res.status(416).end()
    }
    res.set({ 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) })
    return res.status(206).end(f.content.subarray(start, end + 1))
  }
  res.set('Content-Length', String(size))
  return res.status(200).end(f.content)
})))

export default router
