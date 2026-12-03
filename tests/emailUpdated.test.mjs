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
  await sendEmailUpdatedNotifications('t1', args)
  assert.deepEqual(sent.map((s) => s.slice(0, 2)), [['user', 'new@x.com'], ['admin', 'admin1@x.com'], ['admin', 'admin2@x.com']])
  assert.equal(sent[0][2].oldEmail, 'old@x.com')
})

test('no mail: same email, case-only, invalid new, unsupported role', async () => {
  for (const o of [{ newEmail: 'old@x.com' }, { newEmail: ' OLD@X.com ' }, { newEmail: 'bad' }, { role: 'cashier' }, { role: 'b2b_admin' }]) {
    sent.length = 0
    await sendEmailUpdatedNotifications('t1', { ...args, ...o })
    assert.equal(sent.length, 0, JSON.stringify(o))
  }
})

test('branch_manager role supported', async () => {
  sent.length = 0
  await sendEmailUpdatedNotifications('t1', { ...args, role: 'branch_manager' })
  assert.equal(sent.length, 3)
  assert.equal(sent[0][2].roleLabel, 'Branch Manager')
})
