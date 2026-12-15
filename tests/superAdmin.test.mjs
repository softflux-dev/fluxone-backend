// Run: node --test tests/superAdmin.test.mjs   (no database needed)
import test from 'node:test'
import assert from 'node:assert/strict'
import { createCompanySchema, changePasswordSchema, listCompaniesSchema } from '../src/modules/super-admin/superAdmin.validator.js'
import { buildSetPasswordEmail, buildAdminEmailChangedEmail } from '../src/mail/templates/superAdmin.email.js'

const valid = {
  name: ' Acme  Traders ', industry: 'Retail', currency: 'PKR', country: 'Pakistan', state: 'Punjab',
  adminName: 'Ayesha Khan', adminEmail: 'ayesha@acme.example', adminPhone: '+923001234567',
}

test('create company: accepts a valid body and trims', () => {
  const r = createCompanySchema.safeParse({ body: valid, query: {}, params: {} })
  assert.ok(r.success)
  assert.equal(r.data.body.name, 'Acme  Traders')
  assert.equal(r.data.body.state, 'Punjab')
})

test('create company: rejects unsupported currency, bad phone and missing fields', () => {
  for (const patch of [{ currency: 'AED' }, { adminPhone: '0300' }, { adminEmail: 'nope' }, { name: '   ' }, { industry: '' }]) {
    assert.equal(createCompanySchema.safeParse({ body: { ...valid, ...patch }, query: {}, params: {} }).success, false, JSON.stringify(patch))
  }
})

test('create company: enforces English text, names, selections and country-code lengths', () => {
  const cases = [
    ['name', 'A1!', 'Company name must include at least 3 letters.'],
    ['adminName', '12345', 'Must include letters.'],
    ['adminName', 'Jane 123', 'Use only letters, spaces, hyphens, apostrophes, and periods.'],
    ['adminName', 'محمد', 'Only English characters are allowed.'],
    ['adminDesignation', '经理', 'Only English characters are allowed.'],
    ['address', 'لاہور', 'Only English characters are allowed.'],
    ['city', '北京', 'Only English characters are allowed.'],
    ['description', 'x'.repeat(301), 'Description is too long.'],
    ['industry', 'Unknown', 'Choose an industry.'],
    ['country', 'Unknown', 'Choose a country.'],
    ['state', '', 'Choose a state or province for the selected country.'],
    ['state', 'California', 'Choose a state or province for the selected country.'],
    ['adminPhone', '+44301234567', 'Enter 10 digits after +44.'],
    ['adminPhone', '+92300123-567', 'Enter only digits after a valid country code.'],
    ['adminPhone', '+92300123x567', 'Enter only digits after a valid country code.'],
  ]
  for (const [field, value, message] of cases) {
    const result = createCompanySchema.safeParse({ body: { ...valid, [field]: value }, query: {}, params: {} })
    assert.equal(result.error?.issues[0]?.message, message, field)
  }

  const body = { ...valid, name: "A&B Co. 42", adminName: "A. O'Neill-Smith", adminPhone: '+447911123456' }
  assert.equal(createCompanySchema.safeParse({ body, query: {}, params: {} }).success, true)
})

test('change password: new must differ from current and be 8+ chars', () => {
  const run = (body) => changePasswordSchema.safeParse({ body, query: {}, params: {} }).success
  assert.equal(run({ currentPassword: 'abcdefgh', newPassword: 'abcdefgh' }), false)
  assert.equal(run({ currentPassword: 'abcdefgh', newPassword: 'short' }), false)
  assert.equal(run({ currentPassword: 'abcdefgh', newPassword: 'abcdefgh1' }), true)
})

test('list companies: coerces paging and rejects bad status', () => {
  const ok = listCompaniesSchema.safeParse({ body: {}, query: { page: '2', limit: '8', status: 'blocked' }, params: {} })
  assert.ok(ok.success && ok.data.query.page === 2)
  assert.equal(listCompaniesSchema.safeParse({ body: {}, query: { status: 'x' }, params: {} }).success, false)
})

test('set-password email: link, 72h and escaping; never a password', () => {
  const m = buildSetPasswordEmail({ recipientName: 'A<b>', companyName: 'Acme & Co', link: 'http://app/set-password?token=t', expiresInHours: 72 })
  assert.ok(m.html.includes('http://app/set-password?token=t') && m.text.includes('72 hours'))
  assert.ok(m.html.includes('Acme &amp; Co') && !m.html.includes('Acme & Co'))
  assert.doesNotMatch(m.text, /temporary password/i)
})

test('email-changed notice goes to both audiences with different wording', () => {
  const base = { recipientName: 'A', companyName: 'Acme', oldEmail: 'old@x.com', newEmail: 'new@x.com' }
  const old = buildAdminEmailChangedEmail({ ...base, audience: 'old' })
  const now = buildAdminEmailChangedEmail({ ...base, audience: 'new' })
  assert.notEqual(old.subject, now.subject)
  assert.ok(old.text.includes('old@x.com') && old.text.includes('new@x.com') && /signed out/i.test(now.text))
})

test('http: protected routes need a token; bad input is rejected before the database', async () => {
  const { app } = await import('../src/app.js')
  const server = app.listen(0)
  const base = `http://127.0.0.1:${server.address().port}/api`
  try {
    assert.equal((await fetch(`${base}/super-admin/companies`)).status, 401)
    const bad = await fetch(`${base}/super-admin/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"email":"x","password":"1"}' })
    assert.equal(bad.status, 422)
    assert.equal((await fetch(`${base}/auth/set-password/short`)).status, 422)
    const noBody = await fetch(`${base}/super-admin/auth/login`, { method: 'POST' })
    assert.equal(noBody.status, 422)
  } finally {
    server.close()
    const { pool } = await import('../src/config/db.js')
    await pool.end()
    await (await import('../src/config/redis.js')).getRedisClient()?.quit()
  }
})
