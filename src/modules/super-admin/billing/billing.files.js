// PDFs of an enterprise licence: the contract (uploaded at creation) and the signed copy (uploaded with the first payment).
// Files are checked here and stored in billing_license_files. Content is only read for download and for the email attachment.

export const LICENSE_FILE_MAX_BYTES = 5 * 1024 * 1024

const fail = (status, message) => Object.assign(new Error(message), { status })

// Accepts { name, data } where data is base64 (a data: URL prefix is allowed). Returns { fileName, content }.
export function parseLicensePdf(file, label) {
  if (!file || typeof file !== 'object' || !file.data) throw fail(422, `Upload the ${label} as a PDF.`)
  const base64 = String(file.data).replace(/^data:application\/pdf;base64,/, '')
  const content = Buffer.from(base64, 'base64')
  if (content.length === 0) throw fail(422, `The ${label} file is empty.`)
  if (content.length > LICENSE_FILE_MAX_BYTES) throw fail(422, `The ${label} must be 5 MB or smaller.`)
  if (content.subarray(0, 5).toString('latin1') !== '%PDF-') throw fail(422, `The ${label} must be a PDF file.`)
  const base = String(file.name || label).replace(/[^\w.\- ]+/g, '').trim() || label
  const fileName = /\.pdf$/i.test(base) ? base : `${base}.pdf`
  return { fileName, content }
}

// Saves a licence file. A second upload of the same kind replaces the first.
export async function storeLicenseFile(client, { tierId, tenantId, kind, file, actor }) {
  await client.query(
    `INSERT INTO billing_license_files (tier_id, tenant_id, kind, file_name, content, uploaded_by)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (tier_id, kind) DO UPDATE SET file_name = EXCLUDED.file_name, content = EXCLUDED.content,
       uploaded_by = EXCLUDED.uploaded_by, updated_at = now()`,
    [tierId, tenantId, kind, file.fileName, file.content, actor],
  )
}

// Names and upload dates only, for the screens. No file content.
export async function licenseFileMeta(db, tierId) {
  const { rows } = await db.query(
    `SELECT kind, file_name AS "fileName", updated_at AS "uploadedAt" FROM billing_license_files WHERE tier_id = $1`,
    [tierId],
  )
  const byKind = Object.fromEntries(rows.map((r) => [r.kind, r]))
  return { contract: byKind.contract || null, signed: byKind.signed || null }
}

// The file itself, for download or for an email attachment.
export async function licenseFileContent(db, tierId, kind) {
  const { rows } = await db.query(`SELECT file_name AS "fileName", content FROM billing_license_files WHERE tier_id = $1 AND kind = $2`, [tierId, kind])
  return rows[0] || null
}
