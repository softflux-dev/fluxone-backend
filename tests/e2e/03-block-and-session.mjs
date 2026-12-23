import { ok, call, sleep, group, finish, lastInviteToken, API } from './lib.mjs'
process.env.SUITE ||= 'block-and-session'

const T = (await call('POST', '/super-admin/auth/login', { email: 'owner@fluxone.test', password: 'Sup3rAdmin!pass' })).d.token
const C = await call('POST', '/super-admin/companies', { name: 'Block Co', industry: 'Retail', currency: 'PKR', country: 'Pakistan', state: 'Punjab', city: 'Lahore', address: 'x', description: 'd', adminName: 'Bilal', adminEmail: 'bilal@block.example', adminPhone: '+923001234567', adminDesignation: 'Owner' }, T)
await sleep(300)
await call('POST', '/auth/set-password', { token: lastInviteToken(), password: 'Adm1n!pass#1' })
const login = () => call('POST', '/auth/login', { id: 'bilal@block.example', password: 'Adm1n!pass#1' })
const A = (await login()).d
const AT = A.token || A.accessToken

group('Blocking a company stops every user and the POS')
ok((await call('GET', '/auth/me', null, AT)).s === 200, 'Company Admin session works before the block')
ok((await call('POST', `/super-admin/companies/${C.d.id}/block`, { reason: 'Payment dispute' }, T)).s === 200, 'Super Admin blocks the company')
const me = await call('GET', '/auth/me', null, AT)
ok(me.s === 403 && me.j.code === 'TENANT_BLOCKED' && me.e === 'Your company has been blocked. All access has been suspended.', 'Old session answers 403 TENANT_BLOCKED with the block message')
const st = await fetch(API + '/sync/stream', { headers: { authorization: `Bearer ${AT}` } })
ok(st.status === 403 && (await st.json()).code === 'TENANT_BLOCKED', 'POS sync stream reconnect answers 403 TENANT_BLOCKED')
const blockedLogin = await login()
ok(blockedLogin.s === 403, 'Company Admin cannot sign in while blocked')
ok((await call('POST', `/super-admin/companies/${C.d.id}/block`, { reason: 'again' }, T)).s === 409, 'Blocking twice is refused')

group('Unblocking requires the Company Admin to reset their password')
ok((await call('POST', `/super-admin/companies/${C.d.id}/unblock`, null, T)).s === 200, 'Super Admin unblocks the company')
ok((await call('GET', '/auth/me', null, AT)).s === 401, 'Old session stays dead after unblock (user signs in again)')
ok((await login()).s === 401, 'Company Admin cannot sign in with the old password after unblock')
const co = await call('GET', `/super-admin/companies/${C.d.id}/history`, null, T)
ok(co.d.map((h) => h.action).includes('Account Blocked') && co.d.map((h) => h.action).includes('Account Unblocked'), 'History records both actions')
finish()
