import { query } from '../../config/db.js'

// Lock the tenant before inserting so company blocking can revoke every issued session.
export async function createSession({
  id,
  userId,
  tenantId,
  tokenHash,
  expiresAt,
  absoluteExpiresAt,
  userAgent = null,
  ipAddress = null,
  deviceLabel = null,
}) {
  const { rows } = await query(
    `
      INSERT INTO auth_sessions (
        id,
        user_id,
        tenant_id,
        token_hash,
        expires_at,
        absolute_expires_at,
        user_agent,
        ip_address,
        device_label
      )
      SELECT $1, $2, t.id, $4, $5, $6, $7, $8, $9
      FROM tenants t
      WHERE t.id = $3 AND t.status <> 'blocked'
      FOR SHARE OF t
      RETURNING
        id,
        user_id AS "userId",
        tenant_id AS "tenantId",
        expires_at AS "expiresAt",
        absolute_expires_at AS "absoluteExpiresAt",
        revoked_at AS "revokedAt",
        last_seen_at AS "lastSeenAt",
        created_at AS "createdAt"
    `,
    [
      id,
      userId,
      tenantId,
      tokenHash,
      expiresAt,
      absoluteExpiresAt,
      userAgent,
      ipAddress,
      deviceLabel,
    ],
  )
  return rows[0]
}

// One indexed lookup per request. Tenant status and revocation must be live on every worker.
export async function findActiveByTokenHash(tokenHash) {
  const { rows } = await query(
    `
      SELECT
        s.id,
        s.user_id AS "userId",
        s.tenant_id AS "tenantId",
        s.token_hash AS "tokenHash",
        s.expires_at AS "expiresAt",
        s.absolute_expires_at AS "absoluteExpiresAt",
        s.revoked_at AS "revokedAt",
        s.last_seen_at AS "lastSeenAt",
        s.created_at AS "createdAt",
        u.is_active AS "isActive",
        u.plan_blocked_by AS "planBlockedBy",
        u.branch_id AS "branchId",
        r.slug AS role,
        b.status AS "branchStatus",
        t.status AS "tenantStatus"
      FROM auth_sessions s
      JOIN users u
        ON u.id = s.user_id
       AND u.tenant_id = s.tenant_id
      JOIN roles r
        ON r.id = u.role_id
      JOIN tenants t
        ON t.id = s.tenant_id
      LEFT JOIN branches b
        ON b.id = u.branch_id
       AND b.tenant_id = u.tenant_id
      WHERE s.token_hash = $1
      LIMIT 1
    `,
    [tokenHash],
  )
  return rows[0] || null
}

// Lock the tenant before updating the session, in the same order as company blocking.
export async function touchSession(id, { expiresAt = null, lastSeenAt = new Date() } = {}) {
  const { rows } = await query(
    `
      WITH active_tenant AS MATERIALIZED (
        SELECT t.id
        FROM tenants t
        JOIN auth_sessions s ON s.tenant_id = t.id
        WHERE s.id = $1 AND t.status <> 'blocked'
        FOR SHARE OF t
      )
      UPDATE auth_sessions s
      SET
        last_seen_at = $2,
        expires_at = COALESCE($3, s.expires_at)
      FROM active_tenant t
      WHERE s.id = $1 AND s.tenant_id = t.id
        AND s.revoked_at IS NULL
        AND s.expires_at > clock_timestamp()
        AND s.absolute_expires_at > clock_timestamp()
        AND s.last_seen_at < $2::timestamptz - interval '1 minute'
      RETURNING
        s.id,
        s.expires_at AS "expiresAt",
        s.absolute_expires_at AS "absoluteExpiresAt",
        s.last_seen_at AS "lastSeenAt"
    `,
    [id, lastSeenAt, expiresAt],
  )
  return rows[0] || null
}

export async function revokeById(id) {
  const { rowCount } = await query(
    `
      UPDATE auth_sessions
      SET revoked_at = COALESCE(revoked_at, NOW())
      WHERE id = $1
        AND revoked_at IS NULL
    `,
    [id],
  )
  return rowCount > 0
}

export async function revokeByTokenHash(tokenHash) {
  const { rowCount } = await query(
    `
      UPDATE auth_sessions
      SET revoked_at = COALESCE(revoked_at, NOW())
      WHERE token_hash = $1
        AND revoked_at IS NULL
    `,
    [tokenHash],
  )
  return rowCount > 0
}

export async function revokeAllForUser(userId, tenantId) {
  const { rowCount } = await query(
    `
      UPDATE auth_sessions
      SET revoked_at = NOW()
      WHERE user_id = $1
        AND tenant_id = $2
        AND revoked_at IS NULL
    `,
    [userId, tenantId],
  )
  return rowCount
}

// Company blocked by the Super Admin: sign every user of the tenant out at once.
export async function revokeAllForTenant(tenantId, run) {
  const { rowCount } = await run(
    `UPDATE auth_sessions SET revoked_at = NOW() WHERE tenant_id = $1 AND revoked_at IS NULL`,
    [tenantId],
  )
  return rowCount
}

// Kill sessions for every user tied to a branch (branch block).
export async function revokeForBranch(tenantId, branchId) {
  const { rowCount } = await query(
    `
      UPDATE auth_sessions s
      SET revoked_at = NOW()
      FROM users u
      WHERE s.user_id = u.id
        AND s.tenant_id = $1
        AND u.tenant_id = $1
        AND u.branch_id = $2
        AND s.revoked_at IS NULL
    `,
    [tenantId, branchId],
  )
  return rowCount
}

// Phase 2/6 session list UI.
export async function listActiveForUser(userId, tenantId) {
  const { rows } = await query(
    `
      SELECT
        id,
        user_agent AS "userAgent",
        ip_address AS "ipAddress",
        device_label AS "deviceLabel",
        expires_at AS "expiresAt",
        absolute_expires_at AS "absoluteExpiresAt",
        last_seen_at AS "lastSeenAt",
        created_at AS "createdAt"
      FROM auth_sessions
      WHERE user_id = $1
        AND tenant_id = $2
        AND revoked_at IS NULL
        AND expires_at > NOW()
        AND absolute_expires_at > NOW()
      ORDER BY last_seen_at DESC
    `,
    [userId, tenantId],
  )
  return rows
}
