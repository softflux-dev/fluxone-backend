// Requirement notes against the real database (Flow 8 addition).
// Run: node --test --test-concurrency=1 src/modules/super-admin/requirements/requirements.test.js
// Creates "TEST Requirements ..." companies and removes them at the end.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { query, pool } from '../../../config/db.js'
import * as r from './requirements.service.js'

const ACTOR = 'Automated test'
const stamp = Date.now().toString(36)
const created = []
const pdf = (text = 'x') => Buffer.from(`%PDF-1.4\n% ${text}\n`).toString('base64')
const file = (name, size = 64) => ({ name, contentBase64: Buffer.alloc(size, 65).toString('base64') })

async function company(status = 'active') {
  const { rows } = await query(`INSERT INTO tenants (name, slug, status) VALUES ($1, $2, $3) RETURNING id`,
    [`TEST Requirements ${created.length}`, `test-req-${stamp}-${created.length}`, status])
  created.push(rows[0].id)
  return rows[0].id
}
const entries = (tenantId, opts) => r.listRequirements(tenantId, opts)
const historyFor = async (tenantId) => (await query(
  `SELECT notes FROM tenant_audit_log WHERE tenant_id = $1 AND action = 'Requirement' ORDER BY created_at, id`, [tenantId])).rows.map((x) => x.notes)

test('notes only: one entry with its type, author and creation time; no files', async () => {
  const t = await company()
  const out = await r.createRequirement(t, { type: 'design', title: 'Brand', notes: '<h2>Colours</h2><p>Use <strong>blue</strong>.</p>' }, ACTOR)
  assert.deepEqual(out.skippedFiles, [])
  const [e] = await entries(t)
  assert.equal(e.typeLabel, 'Design Requirement')
  assert.equal(e.title, 'Brand')
  assert.equal(e.createdBy, ACTOR)
  assert.ok(e.createdAt instanceof Date)
  assert.equal(e.editedAt, null)
  assert.equal(e.files.length, 0)
  assert.match(e.notes, /<strong>blue<\/strong>/)
})

test('files only: an entry with the files, each with its own uploader and time', async () => {
  const t = await company()
  await r.createRequirement(t, { type: 'general', title: '', notes: '', files: [{ name: 'brief.pdf', contentBase64: pdf() }, file('wire.png')] }, ACTOR)
  const [e] = await entries(t)
  assert.deepEqual(e.files.map((f) => f.name), ['brief.pdf', 'wire.png'])
  assert.equal(e.files[0].mime, 'application/pdf')
  assert.equal(e.files[0].uploadedBy, ACTOR)
  assert.ok(e.files[0].uploadedAt instanceof Date)
  assert.equal(e.files[0].inline, true)
})

test('neither notes nor a file: refused with a message asking for one', async () => {
  const t = await company()
  await assert.rejects(r.createRequirement(t, { type: 'general', notes: '' }, ACTOR), (err) => err.status === 422 && /at least one file/.test(err.message))
  await assert.rejects(r.createRequirement(t, { type: 'general', notes: '<p></p><p>&nbsp;</p>' }, ACTOR), (err) => err.status === 422)
  assert.equal((await entries(t)).length, 0)
})

test('an unsupported (program) file is rejected and the other files are still saved', async () => {
  const t = await company()
  const out = await r.createRequirement(t, { type: 'technical', notes: '', files: [file('setup.exe'), file('spec.docx')] }, ACTOR)
  assert.equal(out.skippedFiles.length, 1)
  assert.equal(out.skippedFiles[0].name, 'setup.exe')
  assert.match(out.skippedFiles[0].reason, /not allowed/)
  const [e] = await entries(t)
  assert.deepEqual(e.files.map((f) => f.name), ['spec.docx'])
})

test('a file over 10 MB is rejected with a message; the other files are still saved', async () => {
  const t = await company()
  const out = await r.createRequirement(t, { type: 'general', notes: 'see attached', files: [file('big.mp4', 10 * 1024 * 1024 + 1), file('ok.pdf')] }, ACTOR)
  assert.equal(out.skippedFiles[0].name, 'big.mp4')
  assert.match(out.skippedFiles[0].reason, /limit is 10 MB/)
  const [e] = await entries(t)
  assert.deepEqual(e.files.map((f) => f.name), ['ok.pdf'])
})

test('a video within the limit is stored and served as a video that can be played in parts', async () => {
  const t = await company()
  await r.createRequirement(t, { type: 'ui_explanation', notes: '', files: [file('walkthrough.mp4', 2000)] }, ACTOR)
  const [e] = await entries(t)
  assert.equal(e.files[0].mime, 'video/mp4')
  assert.equal(e.files[0].inline, true)
  const f = await r.requirementFile(t, e.files[0].id)
  assert.equal(f.content.length, 2000)
})

test('scripts and unsafe links are removed from the notes', async () => {
  const t = await company()
  await r.createRequirement(t, { type: 'general', notes: '<p>hi</p><script>alert(1)</script><a href="javascript:alert(2)">x</a>' }, ACTOR)
  const [e] = await entries(t)
  assert.doesNotMatch(e.notes, /<script/i)
  assert.doesNotMatch(e.notes, /javascript:/i)
  assert.match(e.notes, /<p>hi<\/p>/)
})

test('a pasted image in the notes is stored as a separate file and the notes point at it', async () => {
  const t = await company()
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64')
  await r.createRequirement(t, { type: 'design', notes: `<p>Layout:</p><img src="data:image/png;base64,${png}" alt="shot">` }, ACTOR)
  const [e] = await entries(t)
  assert.equal(e.files.length, 1)
  assert.equal(e.files[0].name, 'pasted-image-1.png')
  assert.equal(e.files[0].mime, 'image/png')
  assert.match(e.notes, new RegExp(`/api/super-admin/companies/${t}/requirements/files/${e.files[0].id}`))
  assert.doesNotMatch(e.notes, /data:image/)
})

test('edit: the title changes, the entry shows edited, and the creation time and author stay the same', async () => {
  const t = await company()
  await r.createRequirement(t, { type: 'general', title: 'Old', notes: '<p>a</p>' }, ACTOR)
  const [before] = await entries(t)
  await new Promise((res) => setTimeout(res, 20))
  await r.updateRequirement(t, before.id, { title: 'New', type: 'technical' }, 'Second Admin')
  const [after] = await entries(t)
  assert.equal(after.title, 'New')
  assert.equal(after.typeLabel, 'Technical Requirement')
  assert.equal(after.createdAt.getTime(), before.createdAt.getTime())
  assert.equal(after.createdBy, ACTOR)
  assert.equal(after.editedBy, 'Second Admin')
  assert.ok(after.editedAt instanceof Date)
  assert.match((await historyFor(t)).at(-1), /Second Admin: .*edited \(type, title\)/)
})

test('edit that leaves no notes and no files is refused', async () => {
  const t = await company()
  await r.createRequirement(t, { type: 'general', notes: '<p>a</p>' }, ACTOR)
  const [e] = await entries(t)
  await assert.rejects(r.updateRequirement(t, e.id, { notes: '<p></p>' }, ACTOR), (err) => err.status === 422)
})

test('files added later: each gets its own upload time and uploader; a file can be removed', async () => {
  const t = await company()
  await r.createRequirement(t, { type: 'general', notes: '<p>a</p>' }, ACTOR)
  const [e] = await entries(t)
  await r.addRequirementFiles(t, e.id, [file('logo.svg')], 'Designer Admin')
  const [after] = await entries(t)
  assert.equal(after.files.length, 1)
  assert.equal(after.files[0].uploadedBy, 'Designer Admin')
  assert.equal(after.files[0].mime, 'image/svg+xml')
  assert.equal(after.files[0].inline, false, 'SVG downloads, it is not shown inline')
  await r.deleteRequirementFile(t, e.id, after.files[0].id, ACTOR)
  assert.equal((await entries(t))[0].files.length, 0)
  assert.ok((await historyFor(t)).some((x) => /file "logo.svg" deleted/.test(x)))
})

test('delete an entry: it and its files are removed and the history says so', async () => {
  const t = await company()
  await r.createRequirement(t, { type: 'general', title: 'Gone', notes: '', files: [file('a.pdf')] }, ACTOR)
  const [e] = await entries(t)
  await r.deleteRequirement(t, e.id, ACTOR)
  assert.equal((await entries(t)).length, 0)
  const { rows } = await query(`SELECT count(*)::int AS n FROM company_requirement_files WHERE tenant_id = $1`, [t])
  assert.equal(rows[0].n, 0)
  assert.ok((await historyFor(t)).some((x) => /"Gone" deleted with 1 file/.test(x)))
})

test('filters: by type, by date range, and search in notes, title and file names', async () => {
  const t = await company()
  await r.createRequirement(t, { type: 'design', title: 'Colours', notes: '<p>navy header</p>' }, ACTOR)
  await r.createRequirement(t, { type: 'technical', title: 'API', notes: '', files: [file('payments-spec.pdf')] }, ACTOR)
  assert.equal((await entries(t, { type: 'design' })).length, 1)
  assert.equal((await entries(t, { q: 'navy' })).length, 1)
  assert.equal((await entries(t, { q: 'Colours' })).length, 1)
  assert.equal((await entries(t, { q: 'payments' })).length, 1)
  assert.equal((await entries(t, { q: 'nothing-like-this' })).length, 0)
  assert.equal((await entries(t, { from: '2999-01-01' })).length, 0)
  assert.equal((await entries(t, { to: '2999-01-01' })).length, 2)
})

test('a blocked company can still have requirements added', async () => {
  const t = await company('blocked')
  await r.createRequirement(t, { type: 'general', notes: '<p>still here</p>' }, ACTOR)
  assert.equal((await entries(t)).length, 1)
})

test('a file is only served for the company it belongs to', async () => {
  const t = await company()
  const other = await company()
  await r.createRequirement(t, { type: 'general', notes: '', files: [file('private.pdf')] }, ACTOR)
  const [e] = await entries(t)
  await assert.rejects(r.requirementFile(other, e.files[0].id), (err) => err.status === 404)
  assert.equal((await r.requirementFile(t, e.files[0].id)).file_name, 'private.pdf')
})

test('history: each add, edit, upload and delete is written to the company history with who did it', async () => {
  const t = await company()
  await r.createRequirement(t, { type: 'general', title: 'T', notes: '<p>x</p>', files: [file('f.pdf')] }, ACTOR)
  const h = await historyFor(t)
  assert.ok(h.some((x) => x.startsWith(`${ACTOR}: General Requirement "T" added`)))
  assert.ok(h.some((x) => x.startsWith(`${ACTOR}: file "f.pdf" uploaded`)))
})

after(async () => {
  if (created.length) await query(`DELETE FROM tenants WHERE id = ANY($1::uuid[])`, [created])
  await pool.end()
})
