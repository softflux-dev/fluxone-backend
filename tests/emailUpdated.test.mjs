// Run: node --experimental-test-module-mocks --test tests/emailUpdated.test.mjs
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { buildEmailUpdatedEmail, buildAdminEmailUpdatedNotification } from '../src/mail/templates/emailUpdated.js'

const base = {
  roleLabel: 'Inventory Manager', branchName: 'Wah <Branch>', oldEmail: 'old@x.com', newEmail: 'new@x.com',
  companyName: 'Acme', recipientName: 'Ali "A" Khan', managerName: 'Ali "A" Khan',
}

test('template A: new/old email, role, branch, login link, escaped, no secrets', () => {
  const m = buildEmailUpdatedEmail({ ...base, loginUrl: 'http://app/login' })
  assert.match(m.subject, /Inventory Manager email address was updated/)
  for (const part of [m.text, m.html]) {
    assert.ok(part.includes('old@x.com') && part.includes('new@x.com') && part.includes('Inventory Manager'))
    assert.ok(part.includes('http://app/login'))
    assert.doesNotMatch(part, /password:|token/i)
  }
  assert.ok(m.html.includes('Wah &lt;Branch&gt;') && !m.html.includes('Wah <Branch>'))
})

test('template B: identifies the manager', () => {
  const m = buildAdminEmailUpdatedNotification(base)
  assert.match(m.subject, /Inventory Manager email address changed/)
  assert.ok(m.text.includes('Ali "A" Khan') && m.html.includes('Ali &quot;A&quot; Khan'))
  assert.ok(m.text.includes('old@x.com') && m.text.includes('new@x.com'))
})

// ---- service: mocked DB + mail ----
const sent = []
let adminRows = [{ email: 'admin1@x.com' }, { email: 'admin2@x.com' }, { email: 'not-an-email' }]
mock.module('../src/config/db.js', {
  namedExports: {
    tenantQuery: async (_t, sql) =>
      /FROM tenants/.test(sql) ? { rows: [{ name: 'Acme' }] } : { rows: adminRows },
  },
})
mock.module('../src/mail/mail.service.js', {
  namedExports: {
    sendEmailUpdatedEmail: async (p) => { sent.push(['user', p.newEmail, p]); return { sent: true } },
    sendAdminEmailUpdatedEmail: async (p) => { sent.push(['admin', p.toEmail, p]); if (p.toEmail === 'admin2@x.com') throw new Error('smtp down'); return { sent: true } },
  },
})
const { sendEmailUpdatedNotifications } = await import('../src/mail/emailUpdated.service.js')
const args = { userName: 'Ali', role: 'inventory_manager', branchName: 'Wah', oldEmail: 'old@x.com', newEmail: 'new@x.com' }

test('real change: 1 to new address + 1 per valid admin; one failure does not throw', async () => {
  sent.length = 0
  await (await sendEmailUpdatedNotifications('t1', args, { retryDelaysMs: [1, 1] }))?.delivered
  assert.deepEqual(sent.map((s) => s.slice(0, 2)), [['user', 'new@x.com'], ['user', 'new@x.com'], ['admin', 'admin1@x.com'], ['admin', 'admin2@x.com'], ['admin', 'admin2@x.com'], ['admin', 'admin2@x.com']]) // admin2 fails -> 3 attempts, no throw
  assert.equal(sent[0][2].oldEmail, 'old@x.com')
})

test('no mail: same email, case-only, invalid new, unsupported role', async () => {
  for (const o of [{ newEmail: 'old@x.com' }, { newEmail: ' OLD@X.com ' }, { newEmail: 'bad' }, { role: 'cashier' }, { role: 'b2b_admin' }]) {
    sent.length = 0
    await (await sendEmailUpdatedNotifications('t1', { ...args, ...o }))?.delivered
    assert.equal(sent.length, 0, JSON.stringify(o))
  }
})

test('branch_manager role supported', async () => {
  sent.length = 0
  await (await sendEmailUpdatedNotifications('t1', { ...args, role: 'branch_manager' }, { retryDelaysMs: [1, 1] }))?.delivered
  assert.equal(sent.length, 6)
  assert.equal(sent[0][2].roleLabel, 'Branch Manager')
})

test('old-address notice: sent to old email, no login link; admins can be skipped', async () => {
  sent.length = 0
  await (await (await sendEmailUpdatedNotifications('t1', { ...args, role: 'branch_manager' }, { notifyAdmins: false }))?.delivered)?.delivered
  assert.deepEqual(sent.map((s) => s[0]), ['user', 'user'])
  assert.deepEqual(sent.map((s) => s[2].audience), [undefined, 'old'])
  const m = buildEmailUpdatedEmail({ ...base, audience: 'old', loginUrl: 'http://app/login' })
  assert.match(m.subject, /was changed/)
  assert.ok(!m.html.includes('http://app/login') && !m.text.includes('http://app/login'))
  assert.doesNotMatch(m.html + m.text, /password:/i)
})

test('returns before delivery finishes; delivery then settles', async () => {
  sent.length = 0
  const r = await sendEmailUpdatedNotifications('t1', args, { notifyAdmins: false, retryDelaysMs: [1, 1] })
  assert.ok(r.delivered instanceof Promise)
  assert.equal((await r.delivered).length, 2)
})
