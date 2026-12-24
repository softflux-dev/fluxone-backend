// Run after npm ci in this directory. Uses an in-memory database and captures outgoing mail.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readdir, readFile } from 'node:fs/promises'
import test from 'node:test'
import bcrypt from 'bcryptjs'
import nodemailer from 'nodemailer'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import './single-connection.mjs'

test('Super Admin password recovery via HTTP', async (t) => {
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
  const email = 'admin@example.com'
  const oldPassword = 'Old password'
  const newPassword = 'New password'
  const passwordHash = await bcrypt.hash(oldPassword, 4)
  await db.query('INSERT INTO super_admins (full_name, email, password_hash, is_active) VALUES ($1,$2,$3,true), ($1,$4,$3,false)',
    ['Test Admin', email, passwordHash, 'inactive@example.com'])
  await pg.start()
  const mail = []
  t.mock.method(nodemailer, 'createTransport', () => ({ sendMail: async (message) => { mail.push(message) } }))
  const stagingOrigin = 'https://staging-fluxone-super-admin.vercel.app'
  Object.assign(process.env, {
    DATABASE_URL: `postgres://test:test@127.0.0.1:${pg.server.address().port}/test`,
    REDIS_URL: '',
    REDIS_URI: '',
    SMTP_HOST: 'unused.local',
    SMTP_USER: 'test@example.com',
    SMTP_PASS: 'unused',
    CLIENT_ORIGIN: `https://staging-fluxone.sprintexa.com,${stagingOrigin}`,
  })

  const { app } = await import('../../../src/app.js')
  pool = (await import('../../../src/config/db.js')).pool
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const auth = `http://127.0.0.1:${server.address().port}/api/super-admin/auth`
  async function request(path, body, { token, ip } = {}) {
    const response = await fetch(`${auth}/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        origin: stagingOrigin,
        ...(body && { 'content-type': 'application/json' }),
        ...(token && { authorization: `Bearer ${token}` }),
        ...(ip && { 'x-forwarded-for': ip }),
      },
      body: body ? JSON.stringify(body) : undefined,
    })
    assert.equal(response.headers.get('access-control-allow-origin'), stagingOrigin)
    return { status: response.status, body: await response.json() }
  }
  const send = (address = email, options) => request('forgot-password', { email: address }, options)
  const verify = (otp) => request('verify-otp', { email, otp })
  const login = (password) => request('login', { email, password })
  const reset = (resetToken, confirmPassword = newPassword) =>
    request('reset-password', { resetToken, newPassword, confirmPassword })
  const lastOtp = () => mail.at(-1).text.match(/\b\d{6}\b/)[0]
  const reopenResendWindow = () => pool.query(
    "UPDATE super_admin_password_resets SET otp_sent_at = now() - interval '61 seconds'",
  )

  const firstSession = (await login(oldPassword)).body.data.token
  const secondSession = (await login(oldPassword)).body.data.token
  const initial = await send()
  assert.equal(initial.status, 200)
  assert.equal(initial.body.data.resendAfterSeconds, 60)
  assert.equal(mail[0].to, email)
  assert.match(mail[0].text, /10 minutes/)
  assert.deepEqual(await send('unknown@example.com'), initial)
  assert.deepEqual(await send('inactive@example.com'), initial)
  assert.deepEqual(await send(email.toUpperCase()), initial)
  assert.equal(mail.length, 1)

  const firstOtp = lastOtp()
  await pool.query("UPDATE super_admin_password_resets SET otp_expires_at = now() - interval '1 second'")
  assert.equal((await verify(firstOtp)).status, 400)
  await reopenResendWindow()
  assert.deepEqual(await send(), initial)
  assert.equal(mail.length, 2)
  assert.equal((await pool.query('SELECT failed_attempts FROM super_admin_password_resets')).rows[0].failed_attempts, 0)
  if (firstOtp !== lastOtp()) assert.equal((await verify(firstOtp)).status, 400)

  const wrongOtp = lastOtp() === '111111' ? '222222' : '111111'
  const { rows: [attempt] } = await pool.query('SELECT failed_attempts FROM super_admin_password_resets')
  for (let i = attempt.failed_attempts; i < 5; i++) assert.equal((await verify(wrongOtp)).status, 400)
  assert.equal((await verify(lastOtp())).status, 400)
  assert.equal((await pool.query('SELECT failed_attempts FROM super_admin_password_resets')).rows[0].failed_attempts, 5)

  await reopenResendWindow()
  assert.equal((await send()).status, 200)
  const verified = await verify(lastOtp())
  assert.equal(verified.status, 200)
  const { resetToken } = verified.body.data
  assert.equal((await verify(lastOtp())).status, 400)
  assert.equal((await reset(resetToken, 'different password')).status, 422)
  const { rows: [token] } = await pool.query('SELECT reset_expires_at FROM super_admin_password_resets')
  await pool.query("UPDATE super_admin_password_resets SET reset_expires_at = now() - interval '1 second'")
  assert.equal((await reset(resetToken)).status, 400)
  await pool.query('UPDATE super_admin_password_resets SET reset_expires_at = $1', [token.reset_expires_at])
  await pool.query(`CREATE FUNCTION fail_revoke() RETURNS trigger AS $$
    BEGIN RAISE EXCEPTION 'test rollback'; END; $$ LANGUAGE plpgsql`)
  await pool.query('CREATE TRIGGER fail_revoke BEFORE UPDATE ON super_admin_sessions FOR EACH ROW EXECUTE FUNCTION fail_revoke()')
  assert.equal((await reset(resetToken)).status, 500)
  assert.equal((await request('me', null, { token: firstSession })).status, 200)
  assert.equal((await login(oldPassword)).status, 200)
  await pool.query('DROP TRIGGER fail_revoke ON super_admin_sessions')
  assert.equal((await reset(resetToken)).status, 200)
  assert.equal((await reset(resetToken)).status, 400)
  assert.equal((await login(oldPassword)).status, 401)
  assert.equal((await login(newPassword)).status, 200)
  for (const token of [firstSession, secondSession]) assert.equal((await request('me', null, { token })).status, 401)

  assert.equal((await send(email, { ip: '192.0.2.1' })).status, 200)
  assert.equal((await send(email.toUpperCase(), { ip: '192.0.2.2' })).status, 429)
  for (let i = 0; i < 30; i++) {
    assert.equal((await send(`unknown${i}@example.com`, { ip: '192.0.2.3' })).status, 200)
  }
  assert.equal((await send('another@example.com', { ip: '192.0.2.3' })).status, 429)
})
