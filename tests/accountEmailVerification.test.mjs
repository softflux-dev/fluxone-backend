// Run with node --experimental-test-module-mocks --test tests/accountEmailVerification.test.mjs
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import test, { mock } from 'node:test'
import express from 'express'
import { errorMiddleware } from '../src/middlewares/error.middleware.js'

const noDatabase = async () => { throw new Error('Unexpected SQL in database-free fixture') }
// Plan limits are read before the proof is checked; these companies have no plan, so no limit applies.
const noPlan = async (sql) => {
  assert.match(sql, /FROM billing_subscriptions/)
  return { rows: [] }
}
const rejectedConsume = async (sql) => {
  assert.match(sql, /SET consumed_at=now\(\)/)
  return { rowCount: 0 }
}
mock.module('../src/config/db.js', {
  namedExports: {
    pool: { query: noDatabase },
    testConnection: noDatabase,
    query: noPlan, tenantClientQuery: noDatabase,
    requireTenantId: (id) => id,
    tenantQuery: async (_tenantId, sql) => {
      assert.match(sql, /FROM branches/)
      return { rows: [{ openingTime: null, closingTime: null, workingDays: [] }] }
    },
    withTransaction: (work) => work({ query: rejectedConsume }),
  },
})
process.env.REDIS_URL = ''
process.env.REDIS_URI = ''
const {
  validateAccountEmail, issueAccountEmailVerification, verifyAccountEmailOtp,
  consumeAccountEmailVerification, accountEmailVerificationStatus,
} = await import('../src/services/accountEmailVerification.js')

test('format, disposable domains, custom MX, fallback, null MX and temporary failure', async () => {
  const mail = { resolveMx: async () => [{ exchange: 'mx.example.com' }] }
  await assert.rejects(validateAccountEmail('bad-address', mail), { status: 400 })
  await assert.rejects(validateAccountEmail('someone@acebote.com', mail), /Temporary email/)
  for (const domain of ['gmail.com', 'hotmail.com', 'outlook.com', 'yahoo.com', 'custom.example']) {
    assert.equal(await validateAccountEmail('Test@' + domain, mail), 'test@' + domain)
  }
  assert.equal(await validateAccountEmail('user@custom.example', {
    resolveMx: async () => [], resolve4: async () => [], resolve6: async () => ['2001:db8::1'],
  }), 'user@custom.example')
  await assert.rejects(validateAccountEmail('user@custom.example', { resolveMx: async () => [{ exchange: '.' }] }), { status: 400 })
  for (const [code, status] of [['ENOTFOUND', 400], ['ETIMEOUT', 503]]) {
    await assert.rejects(validateAccountEmail('user@custom.example', {
      resolveMx: async () => { throw Object.assign(new Error(), { code }) },
    }), { status })
  }
})

test('mocked code-only delivery, cooldown, bound proof, expiry and concurrent consumption', async () => {
  const binding = { email: 'owner@example.test', creator: 'super:fixture', flow: 'company', context: 'draft' }
  let row, sent
  const run = async (sql, values) => {
    if (sql.includes('INSERT INTO')) {
      assert.match(sql, /interval '10 minutes'/)
      assert.match(sql, /interval '1 minute'/)
      if (row) return { rowCount: 0 }
      const [id, creator, flow, context, email, hash] = values
      row = { id, creator, flow, context, email, hash, attempts: 0 }
      return { rowCount: 1 }
    }
    if (sql.includes('pg_advisory_xact_lock')) return { rows: [] }
    if (row.id !== values[0] || row.expired || row.consumed) return { rowCount: 0, rows: [] }
    if (sql.includes('SET attempts=') || sql.includes('SET verified_at=')) {
      assert.match(sql, /creator=\$2 AND flow=\$3 AND context=\$4 AND email=\$5/)
      if (values.slice(1).some((value, index) => value !== [row.creator, row.flow, row.context, row.email][index])) {
        return { rows: [], rowCount: 0 }
      }
    }
    if (sql.includes('SET attempts=')) {
      assert.match(sql, /attempts<5/)
      if (row.verified || row.attempts >= 5) return { rows: [] }
      row.attempts++
      return { rows: [{ hash: row.hash }] }
    }
    if (sql.includes('SET verified_at=')) {
      if (row.verified) return { rowCount: 0 }
      row.verified = true
      return { rowCount: 1 }
    }
    if (sql.includes('SET consumed_at=')) {
      assert.match(sql, /verified_at IS NOT NULL AND consumed_at IS NULL AND expires_at>now\(\)/)
      if (!row.verified || values.slice(1).some((value, index) => value !== [row.creator, row.flow, row.context, row.email][index])) {
        return { rowCount: 0 }
      }
      row.consumed = true
      return { rowCount: 1 }
    }
    assert.match(sql, /creator=\$2 AND flow=\$3/)
    if (values[1] !== row.creator || values[2] !== row.flow) return { rows: [] }
    return { rows: [{ verified: row.verified, attempts: row.attempts }] }
  }
  const options = {
    run, validate: async (email) => email,
    send: async (value) => { sent = value; return { sent: true } },
  }
  const { id } = await issueAccountEmailVerification(binding, options)
  assert.deepEqual(Object.keys(sent).sort(), ['email', 'otp'])
  assert.match(sent.otp, /^\d{6}$/)
  assert.notEqual(row.hash, sent.otp)
  await assert.rejects(issueAccountEmailVerification(binding, options), { status: 429 })
  await assert.rejects(consumeAccountEmailVerification({ query: run }, id, binding))
  for (const change of [{ creator: 'other' }, { flow: 'staff' }, { email: 'other@example.test' }, { context: 'other' }]) {
    assert.equal(await verifyAccountEmailOtp(id, sent.otp, { ...binding, ...change }, run), false)
  }
  assert.equal(row.attempts, 0)
  const wrong = sent.otp === '000000' ? '111111' : '000000'
  for (let i = 0; i < 5; i++) assert.equal(await verifyAccountEmailOtp(id, wrong, binding, run), false)
  assert.equal(await verifyAccountEmailOtp(id, sent.otp, binding, run), false)
  assert.equal((await accountEmailVerificationStatus(id, binding.creator, binding.flow, run)).status, 'locked')
  row.attempts = 0
  row.expired = true
  assert.equal(await verifyAccountEmailOtp(id, sent.otp, binding, run), false)
  row.expired = false
  assert.equal(await verifyAccountEmailOtp(id, sent.otp, binding, run), true)
  assert.equal(await verifyAccountEmailOtp(id, sent.otp, binding, run), false)
  assert.equal((await accountEmailVerificationStatus(id, 'other', binding.flow, run)).status, 'expired')
  for (const change of [{ creator: 'other' }, { flow: 'staff' }, { email: 'other@example.test' }, { context: 'other' }]) {
    await assert.rejects(consumeAccountEmailVerification({ query: run }, id, { ...binding, ...change }))
  }
  const results = await Promise.allSettled([
    consumeAccountEmailVerification({ query: run }, id, binding),
    consumeAccountEmailVerification({ query: run }, id, binding),
  ])
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1)
})

test('direct POST creation fails in all three portal controllers with no proof or a foreign proof', async (t) => {
  const { createCompany } = await import('../src/modules/super-admin/superAdmin.controller.js')
  const { createBranch } = await import('../src/modules/b2b-admin/branches/branches.controller.js')
  const { createStaff } = await import('../src/modules/branch-manager/staff/staff.controller.js')
  const app = express()
  app.use(express.json())
  const tenantId = randomUUID(), branchId = randomUUID(), actorId = randomUUID()
  const fixtures = [
    ['/companies', createCompany, { superAdmin: { id: actorId } }, { name: 'Example Company', adminEmail: 'user@example.test' }],
    ['/branches', createBranch, { tenantId, user: { id: actorId, role: 'b2b_admin' } }, { name: 'Example Branch', managerName: 'Example Manager', managerEmail: 'user@example.test' }],
    ['/staff', createStaff, { tenantId, user: { id: actorId, role: 'branch_manager', branchId } }, { fullName: 'Example Staff', role: 'production_staff', email: 'user@example.test', password: 'fixture password' }],
    ['/admin-staff', createStaff, { tenantId, user: { id: actorId, role: 'b2b_admin' } }, { fullName: 'Example Staff', branchId, role: 'cashier', email: 'fixture-id', contactEmail: 'user@example.test', password: 'fixture password' }],
  ]
  for (const [path, handler, context, body] of fixtures) {
    app.post(path, (req, res) => handler(Object.assign(req, context, {
      validated: { body: { ...body, emailVerificationId: req.body.emailVerificationId } },
    }), res))
  }
  app.use(errorMiddleware)
  const server = app.listen(0, '127.0.0.1')
  t.after(() => new Promise((resolve) => server.close(resolve)))
  await once(server, 'listening')
  for (const [path] of fixtures) {
    for (const emailVerificationId of [undefined, randomUUID()]) {
      const response = await fetch('http://127.0.0.1:' + server.address().port + path, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ emailVerificationId }),
      })
      assert.equal(response.status, 400, path)
      assert.match((await response.json()).error, /verif/i, path)
    }
  }
})
