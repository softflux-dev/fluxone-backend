import { ok, call, sleep, log, group, finish, lastInviteToken } from './lib.mjs'
process.env.SUITE ||= 'super-admin-core'

group('login')
ok((await call('POST', '/super-admin/auth/login', { email: 'owner@fluxone.test', password: 'wrongwrong' })).s === 401, 'bad password 401')
const L = await call('POST', '/super-admin/auth/login', { email: 'OWNER@fluxone.test', password: 'Sup3rAdmin!pass' })
ok(L.s === 200 && L.d.token, 'login ok (case-insensitive email)')
const T = L.d.token
ok((await call('GET', '/super-admin/auth/me', null, T)).d.name === 'Platform Owner', 'me')

group('create company')
const body = { name: 'Acme Traders', industry: 'Retail', currency: 'PKR', country: 'Pakistan', state: 'Punjab', city: 'Lahore', address: '1 Mall Rd', description: 'd',
  adminName: 'Ayesha Khan', adminEmail: 'ayesha@acme.example', adminPhone: '+923001234567', adminDesignation: 'Owner' }
const C = await call('POST', '/super-admin/companies', body, T)
ok(C.s === 201, 'create 201 ' + JSON.stringify(C.j))
const id = C.d?.id
ok(C.d?.passwordSet === false && C.d.currency === 'PKR' && C.d.status === 'active' && C.d.admin.designation === 'Owner', 'company shape')
ok(C.d?.ref === 'ACM-CMP-00001', 'ref')
ok(C.d?.admin?.ref === 'ACM-ADM-00001', 'admin ref')
ok((await call('GET', '/super-admin/companies?q=acm', null, T)).d?.items?.[0]?.id === id, 'search by ref')
ok((await call('GET', '/super-admin/companies?q=acm-adm', null, T)).d?.items?.[0]?.id === id, 'search by admin ref')
await sleep(300)
const link1 = log().match(/Stub set-password link (\S+)/g)?.pop()?.split(' ').pop()
ok(link1 && link1.includes('/set-password?token='), 'invite link emailed (stub)')

group('duplicate company names and login emails are normalized')
for (const [label, patch, message, code] of [
  ['name case/space', { name: '  acme   TRADERS ', adminEmail: 'other@x.example' }, 'A company with this name already exists.', 'COMPANY_NAME_EXISTS'],
  ['email case', { name: 'Other Co', adminEmail: 'AYESHA@acme.example ' }, 'An account with this email already exists.', null],
]) {
  const r = await call('POST', '/super-admin/companies', { ...body, ...patch }, T)
  ok(r.s === 409 && r.e === message && (code == null || r.j.code === code), `${label}: ${r.s} ${r.e}`)
}
ok((await call('POST', '/super-admin/companies', { ...body, currency: 'AED' }, T)).s === 422, 'unsupported currency 422')

group('admin cannot log in before setting a password; invite flow')
ok((await call('POST', '/auth/login', { id: 'ayesha@acme.example', password: 'Whatever123' })).s === 401, 'no login before set-password')
const tok1 = decodeURIComponent(link1.split('token=')[1])
ok((await call('GET', `/auth/set-password/${tok1}`)).d?.companyName === 'Acme Traders', 'invite info')
const R = await call('POST', `/super-admin/companies/${id}/resend-invite`, null, T)
ok(R.s === 200 && R.d.expiresInHours === 72, 'resend ok')
await sleep(300)
const link2 = log().match(/Stub set-password link (\S+)/g)?.pop()?.split(' ').pop()
const tok2 = decodeURIComponent(link2.split('token=')[1])
ok(tok1 !== tok2, 'new token issued')
ok((await call('POST', '/auth/set-password', { token: tok1, password: 'Brandnew#123' })).s === 410, 'old link dead after resend')
ok((await call('POST', '/auth/set-password', { token: tok2, password: 'short' })).s === 422, 'weak password 422')
const S = await call('POST', '/auth/set-password', { token: tok2, password: 'Brandnew#123' })
ok(S.s === 200, 'set password ' + S.e)
ok((await call('POST', '/auth/set-password', { token: tok2, password: 'Another#1234' })).s === 410, 'link single-use')
ok((await call('POST', `/super-admin/companies/${id}/resend-invite`, null, T)).s === 409, 'resend refused once password set')
const AL = await call('POST', '/auth/login', { id: 'ayesha@acme.example', password: 'Brandnew#123' })
ok(AL.s === 200 && AL.d.user.role === 'b2b_admin', 'company admin can log in ' + AL.e)
const AT = AL.d?.token

group('list / detail / dashboard')
const list = await call('GET', '/super-admin/companies?q=ayesha&page=1&limit=8', null, T)
ok(list.d.items.length === 1 && list.d.stats.all >= 1 && list.d.pagination.total === 1, 'search by admin name ' + JSON.stringify(list.d?.pagination))
ok((await call('GET', '/super-admin/companies?status=blocked', null, T)).d.items.length === 0, 'blocked filter empty')
ok((await call('GET', `/super-admin/companies/${id}`, null, T)).d.name === 'Acme Traders', 'detail')
ok((await call('GET', '/super-admin/companies/not-a-uuid', null, T)).s === 422, 'bad id 422')
const dash = await call('GET', '/super-admin/dashboard', null, T)
ok(dash.d.total >= 1 && dash.d.recent.length >= 1, 'dashboard')

group('edit: currency + admin email')
const noop = await call('PATCH', `/super-admin/companies/${id}`, body, T)
ok(noop.s === 200, 'no-op edit ok')
const ed = await call('PATCH', `/super-admin/companies/${id}`, { ...body, currency: 'USD', adminEmail: 'ayesha.k@acme.example' }, T)
ok(ed.s === 200 && ed.d.currency === 'USD' && ed.d.admin.email === 'ayesha.k@acme.example', 'edit applied ' + ed.e)
ok((await call('GET', '/auth/me', null, AT)).s === 401, 'admin signed out everywhere after email change')
ok((await call('POST', '/auth/login', { id: 'ayesha@acme.example', password: 'Brandnew#123' })).s === 401, 'old email no longer logs in')
ok((await call('POST', '/auth/login', { id: 'ayesha.k@acme.example', password: 'Brandnew#123' })).s === 200, 'new email logs in')
const dupEdit = await call('PATCH', `/super-admin/companies/${id}`, { ...body, name: 'Second Co', adminEmail: 'ayesha.k@acme.example' }, T)
ok(dupEdit.s === 200, 'rename ok')
const C2 = await call('POST', '/super-admin/companies', { ...body, name: 'Beta Foods', adminEmail: 'beta@acme.example' }, T)
ok((await call('PATCH', `/super-admin/companies/${C2.d.id}`, { ...body, name: 'beta foods', adminEmail: 'beta@acme.example' }, T)).s === 200, 'editing own name casing allowed')
ok((await call('PATCH', `/super-admin/companies/${C2.d.id}`, { ...body, name: ' SECOND   co ', adminEmail: 'beta@acme.example' }, T)).s === 409, 'edit to a clashing name 409')

group('block / unblock')
const al2 = await call('POST', '/auth/login', { id: 'ayesha.k@acme.example', password: 'Brandnew#123' })
const bl = await call('POST', `/super-admin/companies/${id}/block`, { reason: 'Dispute' }, T)
ok(bl.s === 200 && bl.d.status === 'blocked', 'block ' + bl.e)
ok((await call('GET', '/auth/me', null, al2.d.token)).s === 403, 'existing session rejected (403)')
const lb = await call('POST', '/auth/login', { id: 'ayesha.k@acme.example', password: 'Brandnew#123' })
ok(lb.s === 403 && lb.j.code === 'TENANT_BLOCKED', 'login refused while blocked')
ok((await call('POST', `/super-admin/companies/${id}/block`, {}, T)).s === 409, 'double block 409')
ok((await call('POST', `/super-admin/companies/${id}/unblock`, null, T)).d.status === 'active', 'unblock')
ok((await call('POST', '/auth/login', { id: 'ayesha.k@acme.example', password: 'Brandnew#123' })).s === 200, 'login works again')

group('history (role only, no names)')
const H = (await call('GET', `/super-admin/companies/${id}/history`, null, T)).d
const actions = H.map((h) => h.action)
for (const a of ['Account Created', 'Set-Password Link Resent', 'Details Updated', 'Account Blocked', 'Account Unblocked']) ok(actions.includes(a), 'history has ' + a)
ok(H.every((h) => ['super_admin', 'company_admin'].includes(h.by)), 'actor is a role, not a name')
ok(H.find((h) => h.action === 'Details Updated' && /signed out everywhere/.test(h.notes) && /Currency \(PKR → USD\)/.test(h.notes)), 'details note mentions currency + sign-out')

group('settings')
ok((await call('PATCH', '/super-admin/me', { name: 'Zara Qureshi', phone: '+923001112233', designation: 'Ops' }, T)).d.name === 'Zara Qureshi', 'profile update')
ok((await call('POST', '/super-admin/me/email/otp', { email: 'zara@fluxone.test', password: 'nope' }, T)).s === 400, 'otp needs password')
ok((await call('POST', '/super-admin/me/email/otp', { email: 'zara@fluxone.test', password: 'Sup3rAdmin!pass' }, T)).s === 200, 'otp sent')
await sleep(300)
const otp = log().match(/Stub super-admin OTP (\d{6})/g)?.pop()?.split(' ').pop()
ok((await call('POST', '/super-admin/me/email/verify', { code: otp === '000000' ? '111111' : '000000' }, T)).s === 422, 'wrong otp 422')
const V = await call('POST', '/super-admin/me/email/verify', { code: otp }, T)
ok(V.s === 200 && V.d.signedOut, 'email verified')
ok((await call('GET', '/super-admin/auth/me', null, T)).s === 401, 'signed out after email change')
const L2 = await call('POST', '/super-admin/auth/login', { email: 'zara@fluxone.test', password: 'Sup3rAdmin!pass' })
ok(L2.s === 200, 'login with new email')
const PW = await call('POST', '/super-admin/me/password', { currentPassword: 'Sup3rAdmin!pass', newPassword: 'N3wSuper!pass' }, L2.d.token)
ok(PW.s === 200, 'password change')
ok((await call('GET', '/super-admin/auth/me', null, L2.d.token)).s === 401, 'signed out after password change')
ok((await call('POST', '/super-admin/auth/login', { email: 'zara@fluxone.test', password: 'N3wSuper!pass' })).s === 200, 'new password works')
const LO = await call('POST', '/super-admin/auth/login', { email: 'zara@fluxone.test', password: 'N3wSuper!pass' })
await call('POST', '/super-admin/auth/logout', null, LO.d.token)
ok((await call('GET', '/super-admin/auth/me', null, LO.d.token)).s === 401, 'logout revokes')

finish()
