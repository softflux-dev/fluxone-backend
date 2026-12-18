import { query } from '../config/db.js'

const UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const UUID = new RegExp(`^${UUID_PATTERN}$`, 'i')
const ISSUED_ID = /^[A-Z]{3}-[A-Z]{3}-\d{5}$/i
const PRODUCT_ID = /^[A-Z]{3}-ITM-\d{5}$/
const WEB_LINK = /^\/(?:admin|branch|inventory|super-admin|workspace)(?:[/?#]|$)/
const UUID_IN_LINK = new RegExp(UUID_PATTERN, 'ig')
const UUID_REFERENCE_FIELDS = new Set(['createdBy', 'updatedBy', 'approvedBy', 'requestedBy', 'deletedBy', 'actor', 'target', 'reference'])
const OPAQUE_FIELDS = new Set(['token', 'accessToken', 'refreshToken', 'resetToken', 'deviceId', 'externalId', 'eventId', 'idempotencyKey'])

function usesIssuedIds(req) {
  return req.get('X-Record-Ids') === 'issued' && !/^\/api\/sync(?:[/?]|$)/i.test(req.originalUrl)
}

function requestScope(req) {
  return { tenantId: req.tenantId || null, platform: Boolean(req.superAdmin) }
}

function responseScope(req, data) {
  const scope = requestScope(req)
  if (data?.token && req.method === 'POST') {
    const path = req.originalUrl.split('?')[0].replace(/\/$/, '').toLowerCase()
    if (path === '/api/auth/login' && UUID.test(data.tenantId)) scope.tenantId = data.tenantId
    if (path === '/api/super-admin/auth/login') scope.platform = true
  }
  return scope
}

function visitResponse(value, mapId, field) {
  if (typeof value === 'string') {
    if (OPAQUE_FIELDS.has(field)) return value
    if (UUID.test(value) && (!field || isIdField(field) || UUID_REFERENCE_FIELDS.has(field))) return mapId(value)
    if (WEB_LINK.test(value) && /(?:link|url|href|path|target)$/i.test(field)) return value.replace(UUID_IN_LINK, mapId)
    return value
  }
  if (Array.isArray(value)) return value.map((entry) => visitResponse(entry, mapId, field))
  if (!value || typeof value !== 'object' || value instanceof Date || Buffer.isBuffer(value)) return value

  const output = Object.fromEntries(Object.entries(value).map(([key, entry]) => [
    UUID.test(key) ? mapId(key) : key,
    visitResponse(entry, mapId, key),
  ]))
  if ([output.display_id, output.id, output.productDisplayId, output.productId, output.itemId].some((id) => PRODUCT_ID.test(id))) {
    delete output.itemCode
    delete output.item_code
  }
  if (output.parentDisplayId) delete output.parentItemCode
  if (output.componentDisplayId) delete output.componentItemCode
  if (/^[A-Z]{3}-PCR-\d{5}$/.test(output.id) && output.ref) output.ref = output.id
  if (output.entityType === 'profile_change_request' && ISSUED_ID.test(output.entityId) && UUID.test(value.entityId) && typeof output.body === 'string') {
    output.body = output.body.replace(`REQ-${value.entityId.slice(0, 6).toUpperCase()}`, output.entityId)
  }
  if ([output.display_id, output.displayId, output.id].some((id) => ISSUED_ID.test(id))) {
    delete output.legacyId
    delete output.legacy_id
  }
  return output
}

export function webRecordResponses(req, res, next) {
  if (!usesIssuedIds(req)) return next()
  const json = res.json.bind(res)
  res.json = (payload) => {
    if (res.statusCode >= 400 || !payload || payload.success === false) return json(payload)
    const { tenantId, platform } = responseScope(req, payload.data)
    if (!tenantId && !platform) return json(payload)

    const ids = new Set()
    const scannedPayload = visitResponse(payload, (id) => {
      const uuid = id.toLowerCase()
      const knownId = req.deletedWebRecordIds?.get(uuid)
      if (knownId) return knownId
      ids.add(uuid)
      return id
    })
    if (!ids.size) return json(scannedPayload)

    return query('SELECT * FROM resolve_or_issue_web_record_ids($1::uuid[], $2::uuid, $3::boolean)', [[...ids], tenantId, platform])
      .then(({ rows }) => {
        const issued = new Map(rows.map(({ record_id, display_id }) => [record_id, display_id]))
        return json(visitResponse(payload, (id) => {
          const uuid = id.toLowerCase()
          return issued.get(uuid) ?? req.deletedWebRecordIds?.get(uuid) ?? id
        }))
      }).catch(next)
  }
  return next()
}

function isIdField(key) {
  return /^(?:id|ids)$|(?:Id|Ids|_id|_ids)$/.test(key)
}

function visitBody(value, mapId, field = '') {
  if (typeof value === 'string') return isIdField(field) && ISSUED_ID.test(value) ? mapId(value) : value
  if (Array.isArray(value)) return value.map((entry) => visitBody(entry, mapId, field))
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, visitBody(entry, mapId, key)]))
}

async function resolveIncoming(req, visit) {
  const { tenantId, platform } = requestScope(req)
  if (!usesIssuedIds(req) || (!tenantId && !platform)) return
  const ids = new Set()
  visit((id) => {
    ids.add(id.toUpperCase())
    return id
  })
  if (!ids.size) return
  const { rows } = await query(`
    SELECT DISTINCT ON (display_id) record_id, display_id
    FROM (
      SELECT id AS record_id, display_id, 0 AS priority FROM web_record_sources
      WHERE display_id = ANY($1::text[]) AND ($3::boolean OR tenant_id = $2::uuid)
      UNION ALL
      SELECT record_id, display_id, 1 AS priority FROM web_record_identifiers
      WHERE display_id = ANY($1::text[]) AND ($3::boolean OR tenant_id = $2::uuid)
    ) candidates
    ORDER BY display_id, priority
  `, [[...ids], tenantId, platform])
  const records = new Map(rows.map(({ record_id, display_id }) => [display_id, record_id]))
  if (req.method === 'DELETE') {
    req.deletedWebRecordIds = new Map(rows.map(({ record_id, display_id }) => [record_id, display_id]))
  }
  visit((id) => records.get(id.toUpperCase()) ?? id)
}

export async function resolveWebRecordRequest(req, _res, next) {
  await resolveIncoming(req, (mapId) => {
    const queryStart = req.url.indexOf('?')
    const originalPath = queryStart < 0 ? req.url : req.url.slice(0, queryStart)
    const originalParams = new URLSearchParams(queryStart < 0 ? '' : req.url.slice(queryStart + 1))
    const pathname = originalPath.split('/').map((value) => ISSUED_ID.test(value) ? mapId(value) : value).join('/')
    const params = new URLSearchParams()
    for (const [key, value] of originalParams) {
      const converted = isIdField(key) ? value.split(',').map((part) => ISSUED_ID.test(part) ? mapId(part) : part).join(',') : value
      params.append(key, converted)
    }
    const queryString = params.toString()
    if (pathname !== originalPath || queryString !== originalParams.toString()) {
      req.url = pathname + (queryString ? `?${queryString}` : '')
    }
    if (req.body && !/^\/auth\//i.test(originalPath)) req.body = visitBody(req.body, mapId)
  })
  next()
}

export async function resolveWebRecordForm(req) {
  if (!req.is?.('multipart/form-data') || /^\/api\/auth(?:[/?]|$)/i.test(req.originalUrl)) return
  if (typeof req.body?.hardwareAssignments === 'string' && usesIssuedIds(req)) {
    try {
      req.body.hardwareAssignments = JSON.parse(req.body.hardwareAssignments)
    } catch {
      // Keep invalid input for the existing validator to report.
    }
  }
  await resolveIncoming(req, (mapId) => {
    req.body = visitBody(req.body, mapId)
  })
}
