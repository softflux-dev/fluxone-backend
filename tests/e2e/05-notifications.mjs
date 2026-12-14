// Emails (stub mailer log) and in-app notifications around block/unblock and change requests, per the SRS.
import { ok, call, sleep, log, group, finish } from './lib.mjs'
process.env.SUITE ||= 'notifications'
const mailed = (to, subject) => new RegExp(`to: '${to.replace(/[.+]/g, '\\$&')}',\\s+subject: '${subject}'`).test(log())

const T = (await call('POST', '/super-admin/auth/login', { email: 'owner@fluxone.test', password: 'Sup3rAdmin!pass' })).d.token
const C = await call('POST', '/super-admin/companies', { name: 'Notice Co', industry: 'Retail', currency: 'PKR', country: 'Pakistan', state: 'Punjab', city: 'Lahore', address: 'x', description: 'd', adminName: 'Sara Noor', adminEmail: 'sara@notice.example', adminPhone: '+923001234567', adminDesignation: 'Owner' }, T)
const id = C.d.id
await sleep(300)
const tok = decodeURIComponent(log().match(/Stub set-password link (\S+)/g).pop().split(' ').pop().split('token=')[1])
await call('POST', '/auth/set-password', { token: tok, password: 'Adm1n!pass#1' })
const login = async () => { const r = (await call('POST', '/auth/login', { id: 'sara@notice.example', password: 'Adm1n!pass#1' })).d; return r?.token || r?.accessToken }
let AT = await login()

group('block and unblock emails')
ok((await call('POST', `/super-admin/companies/${id}/block`, { reason: 'Unpaid invoice' }, T)).s === 200, 'block')
await sleep(400)
ok(mailed('sara@notice.example', 'Your Flux One Account Has Been Suspended'), 'block emails the Company Admin')
ok((await call('POST', `/super-admin/companies/${id}/unblock`, null, T)).s === 200, 'unblock')
await sleep(400)
ok(mailed('sara@notice.example', 'Your Flux One Account Has Been Restored'), 'unblock emails the Company Admin')
AT = await login()

group('new request reaches the Super Admin')
const S1 = await call('POST', '/admin/profile-requests', { fields: { phone: { to: '+923009998877', reason: 'Lost old SIM' } } }, AT)
ok(S1.s === 201 && /^REQ-[0-9A-F]{6}$/.test(S1.d.ref), 'request has a REQ- ID')
await sleep(400)
ok(mailed('owner@fluxone.test', 'New change request from Notice Co'), 'Super Admin is emailed about the new request')

group('approval')
ok((await call('POST', `/super-admin/requests/${S1.d.id}/approve`, null, T)).s === 200, 'approve')
await sleep(400)
ok(mailed('sara@notice.example', 'Your Change Request Has Been Approved'), 'approval emails the Company Admin')
const N1 = await call('GET', '/notifications', null, AT)
ok(JSON.stringify(N1.j).includes('change_request_approved') && JSON.stringify(N1.j).includes(S1.d.ref), 'approval shows in the Company Admin bell with the request ID')

group('rejection')
const S2 = await call('POST', '/admin/profile-requests', { fields: { designation: { to: 'Director', reason: 'Promoted today' } } }, AT)
ok(S2.s === 201, 'second request')
ok((await call('POST', `/super-admin/requests/${S2.d.id}/reject`, { reason: 'Please send proof of the promotion' }, T)).s === 200, 'reject')
await sleep(400)
ok(mailed('sara@notice.example', 'Your Change Request Was Not Approved'), 'rejection emails the Company Admin')
const N2 = await call('GET', '/notifications', null, AT)
ok(JSON.stringify(N2.j).includes('change_request_rejected') && JSON.stringify(N2.j).includes('Please send proof of the promotion'), 'rejection shows in the bell with the reason')
const unread = await call('GET', '/notifications/unread-count', null, AT)
ok(JSON.stringify(unread.j).match(/\d+/) && Number(JSON.stringify(unread.d).match(/\d+/)[0]) >= 2, 'bell unread count includes both')
finish()
