// Run after npm ci in this directory. Uses an isolated, in-memory database.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readdir, readFile } from 'node:fs/promises'
import test from 'node:test'
import bcrypt from 'bcryptjs'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import './single-connection.mjs'

test('company block immediately denies every tenant role and commits with session revocation', async (t) => {
  const db = await PGlite.create()
  const pg = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0 })
  let server
  let pool
  t.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve))
    await pool?.end()
    await pg.stop()
    await db.close()
  })
  const migrations = new URL('../../../database/migrations/', import.meta.url)
  for (const file of (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort()) {
    await db.exec((await readFile(new URL(file, migrations), 'utf8')).replace(/CREATE EXTENSION[^;]*;/gi, ''))
  }

  const roles = [
    { id: 3, email: 'company@example.com', path: 'admin/dashboard' },
    { id: 2, email: 'branch@example.com', path: 'branch/dashboard' },
    { id: 1, email: 'inventory@example.com', path: 'inventory/dashboard' },
    { id: 4, email: 'cashier@example.com', path: 'sync/stream' },
  ]
  const password = 'Test password'
  const hash = await bcrypt.hash(password, 4)
  const { rows: [company, otherCompany] } = await db.query(
    "INSERT INTO tenants (name, slug) VALUES ('Block Co','block-co'), ('Other Co','other-co') RETURNING id",
  )
  const { rows: [branch] } = await db.query(
    "INSERT INTO branches (tenant_id, name) VALUES ($1, 'Test Branch') RETURNING id",
    [company.id],
  )
  const { rows: [admin] } = await db.query(
    "INSERT INTO users (tenant_id, role_id, full_name, email, password_hash) VALUES ($1,3,'Company Admin',$2,$3) RETURNING id",
    [company.id, roles[0].email, hash],
  )
  for (const role of roles.slice(1)) {
    await db.query(
      'INSERT INTO users (tenant_id, branch_id, role_id, full_name, email, password_hash) VALUES ($1,$2,$3,$4,$4,$5)',
      [company.id, branch.id, role.id, role.email, hash],
    )
  }
  await db.query(
    "INSERT INTO users (tenant_id, role_id, full_name, email, password_hash) VALUES ($1,3,'Other Admin','other@example.com',$2)",
    [otherCompany.id, hash],
  )
  await db.query(
    "INSERT INTO super_admins (full_name, email, password_hash) VALUES ('Platform Admin','platform@example.com',$1)",
    [hash],
  )
  await pg.start()
  Object.assign(process.env, {
    DATABASE_URL: `postgres://test:test@127.0.0.1:${pg.server.address().port}/test`,
    REDIS_URL: '',
    REDIS_URI: '',
    SESSION_SLIDING: 'true',
  })
  const { app } = await import('../../../src/app.js')
  pool = (await import('../../../src/config/db.js')).pool
  const { createSession, touchSession } = await import('../../../src/modules/auth/auth_sessions.model.js')
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}/api`
  async function request(path, { body, token } = {}) {
    const response = await fetch(`${base}/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        ...(body && { 'content-type': 'application/json' }),
        ...(token && { authorization: `Bearer ${token}` }),
      },
      body: body ? JSON.stringify(body) : undefined,
    })
    return { status: response.status, body: await response.json() }
  }
  const login = (id) => request('auth/login', { body: { id, password } })
  const platform = await request('super-admin/auth/login', { body: { email: 'platform@example.com', password } })
  assert.equal(platform.status, 200)
  const action = (verb) => request(`super-admin/companies/${company.id}/${verb}`, { body: {}, token: platform.body.data.token })
  const sessions = []
  for (const role of roles) {
    const result = await login(role.email)
    assert.equal(result.status, 200, role.email)
    const { token, sessionId } = result.body.data
    assert.equal((await request('auth/me', { token })).status, 200)
    sessions.push({ ...role, token, sessionId })
  }
  const otherToken = (await login('other@example.com')).body.data.token
  const first = sessions[0]
  const expiry = new Date(Date.now() + 3600_000)
  const extended = new Date(Date.now() + 7200_000)
  const lastSeen = new Date(Date.now() - 120_000)
  const eligible = () => pool.query('UPDATE auth_sessions SET expires_at=$2, last_seen_at=$3 WHERE id=$1', [first.sessionId, expiry, lastSeen])
  await eligible()
  assert.equal((await touchSession(first.sessionId, { expiresAt: extended })).expiresAt.getTime(), extended.getTime())
  await eligible()
  const assertBlocked = ({ status, body }) => {
    assert.equal(status, 403)
    assert.equal(body.code, 'TENANT_BLOCKED')
    assert.equal(body.error, 'Your company has been blocked. All access has been suspended.')
  }

  // Simulate a committed write by another worker without any process-local invalidation.
  await pool.query("UPDATE tenants SET status='blocked' WHERE id=$1", [company.id])
  assertBlocked(await request('auth/me', { token: first.token }))
  assert.equal(await touchSession(first.sessionId, { expiresAt: extended }), null)
  assert.equal(await createSession({
    id: randomUUID(), userId: admin.id, tenantId: company.id, tokenHash: 'test-blocked-login',
    expiresAt: expiry, absoluteExpiresAt: extended,
  }), undefined)
  const { rows: [untouched] } = await pool.query(
    'SELECT expires_at, last_seen_at, revoked_at FROM auth_sessions WHERE id=$1', [first.sessionId],
  )
  assert.equal(untouched.revoked_at, null)
  assert.equal(untouched.expires_at.getTime(), expiry.getTime())
  assert.equal(untouched.last_seen_at.getTime(), lastSeen.getTime())
  await pool.query("UPDATE tenants SET status='active' WHERE id=$1", [company.id])

  await pool.query(`CREATE FUNCTION fail_tenant_revoke() RETURNS trigger AS $$
    BEGIN RAISE EXCEPTION 'test revocation failure'; END; $$ LANGUAGE plpgsql`)
  await pool.query(`CREATE TRIGGER fail_tenant_revoke BEFORE UPDATE OF revoked_at ON auth_sessions
    FOR EACH ROW EXECUTE FUNCTION fail_tenant_revoke()`)
  assert.equal((await action('block')).status, 500)
  assert.equal((await pool.query('SELECT status FROM tenants WHERE id=$1', [company.id])).rows[0].status, 'active')
  assert.equal((await request('auth/me', { token: first.token })).status, 200)
  await pool.query('DROP TRIGGER fail_tenant_revoke ON auth_sessions')

  const blocked = await action('block')
  assert.equal(blocked.status, 200)
  assert.equal(blocked.body.data.status, 'blocked')
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM auth_sessions WHERE tenant_id=$1 AND revoked_at IS NULL', [company.id])).rows[0].count, 0)
  for (const { token, path, email } of sessions) {
    assertBlocked(await request(path, { token }))
    assertBlocked(await login(email))
  }
  assert.equal((await request('auth/me', { token: otherToken })).status, 200)
  assert.equal((await action('unblock')).status, 200)
  for (const { token } of sessions) assert.equal((await request('auth/me', { token })).status, 401)
  assert.equal((await login(first.email)).status, 200)
})
