import { ok, call, sleep, log, group, finish, lastInviteToken, API } from './lib.mjs'
process.env.SUITE ||= 'change-requests'
const T = (await call('POST', '/super-admin/auth/login', { email: 'owner@fluxone.test', password: 'Sup3rAdmin!pass' })).d.token
const C = await call('POST', '/super-admin/companies', { name: 'Req Co', industry: 'Retail', currency: 'PKR', country: 'Pakistan', state: 'Punjab', city: 'Lahore', address: 'x', description: 'd', adminName: 'Ayesha Khan', adminEmail: 'ayesha@req.example', adminPhone: '+923001234567', adminDesignation: 'Owner' }, T)
await sleep(300)
const tok = decodeURIComponent(log().match(/Stub set-password link (\S+)/g).pop().split(' ').pop().split('token=')[1])
ok((await call('POST', '/auth/set-password', { token: tok, password: 'Adm1n!pass#1' })).s === 200, 'set password')
const A = (await call('POST', '/auth/login', { id: 'ayesha@req.example', password: 'Adm1n!pass#1' })).d
const AT = A?.token || A?.accessToken
ok(!!AT, 'admin login ' + JSON.stringify(A)?.slice(0, 80))

// live stream
const ctl = new AbortController(); const frames = []
fetch(API + '/super-admin/events', { headers: { authorization: `Bearer ${T}` }, signal: ctl.signal }).then(async (r) => { const rd = r.body.getReader(); const dec = new TextDecoder(); for (;;) { const { value, done } = await rd.read(); if (done) break; frames.push(dec.decode(value)) } }).catch(() => {})
await sleep(500)
ok(frames.join('').includes('event: requests') && frames.join('').includes('"pending":0'), 'sse initial counts')

group('submit')
ok((await call('POST', '/admin/profile-requests', { fields: {} }, AT)).s === 422, 'empty rejected')
ok((await call('POST', '/admin/profile-requests', { fields: { currency: { to: 'USD', reason: 'because' } } }, AT)).s === 422, 'currency not requestable')
ok((await call('POST', '/admin/profile-requests', { fields: { phone: { to: '12', reason: 'new sim' } } }, AT)).s === 422, 'bad phone')
const S = await call('POST', '/admin/profile-requests', { fields: { phone: { to: '+923009998877', reason: 'Lost old SIM' }, designation: { to: 'Director', reason: 'Promoted today' } } }, AT)
ok(S.s === 201 && S.d.status === 'pending' && S.d.fields.phone.from === '+923001234567', 'submit ' + JSON.stringify(S.j).slice(0, 150))
ok((await call('POST', '/admin/profile-requests', { fields: { name: { to: 'Ayesha K', reason: 'legal name' } } }, AT)).s === 409, 'one pending at a time')
await sleep(400)
ok(frames.join('').includes('"pending":1'), 'sse pushed pending=1')

group('list')
const L = await call('GET', '/super-admin/requests?status=pending', null, T)
ok(L.d.items.length === 1 && L.d.counts.pending === 1 && L.d.items[0].companyName === 'Req Co', 'list')
ok((await call('GET', '/super-admin/requests?q=req%20co', null, T)).d.items.length === 1, 'search')
ok((await call('GET', '/super-admin/requests', null, AT)).s === 401, 'tenant token cannot use super-admin')
const rid = S.d.id
group('reject needs reason, then cancel path')
ok((await call('POST', `/super-admin/requests/${rid}/reject`, { reason: 'no' }, T)).s === 422, 'reject reason required')
const Mine = await call('GET', '/admin/profile-requests', null, AT)
ok(Mine.d.requests.length === 1 && Mine.d.current.phone === '+923001234567', 'mine')
ok((await call('DELETE', `/admin/profile-requests/${rid}`, null, AT)).s === 200, 'cancel')
ok((await call('POST', `/super-admin/requests/${rid}/approve`, null, T)).s === 409, 'cannot approve cancelled')
group('approve')
const S2 = await call('POST', '/admin/profile-requests', { fields: { phone: { to: '+923009998877', reason: 'Lost old SIM' }, email: { to: 'ayesha.new@req.example', reason: 'Domain moved' } } }, AT)
ok(S2.s === 201, 'resubmit')
const Ap = await call('POST', `/super-admin/requests/${S2.d.id}/approve`, null, T)
ok(Ap.s === 200 && Ap.d.status === 'approved', 'approve ' + JSON.stringify(Ap.j).slice(0, 120))
const co = await call('GET', `/super-admin/companies/${C.d.id}`, null, T)
ok(co.d.admin.phone === '+923009998877' && co.d.admin.email === 'ayesha.new@req.example', 'applied to admin')
ok((await call('GET', '/auth/me', null, AT)).s === 401, 'admin signed out after email change')
ok((await call('POST', `/super-admin/requests/${S2.d.id}/approve`, null, T)).s === 409, 'no double approve')
const H = await call('GET', `/super-admin/companies/${C.d.id}/history`, null, T)
const acts = H.d.map((h) => `${h.action}:${h.by}`)
ok(['Change Request Submitted:company_admin', 'Change Request Cancelled:company_admin', 'Change Request Approved:super_admin'].every((a) => acts.includes(a)), 'history ' + acts.join(','))
await sleep(300)
ok(frames.join('').includes('"pending":0'), 'sse pushed pending=0')
// reject path
const A2 = (await call('POST', '/auth/login', { id: 'ayesha.new@req.example', password: 'Adm1n!pass#1' })).d
const S3 = await call('POST', '/admin/profile-requests', { fields: { name: { to: 'A. Khan', reason: 'Short name' } } }, A2.token || A2.accessToken)
const Rj = await call('POST', `/super-admin/requests/${S3.d.id}/reject`, { reason: 'Name must match your CNIC' }, T)
ok(Rj.s === 200 && Rj.d.status === 'rejected' && Rj.d.rejectReason === 'Name must match your CNIC', 'reject')
ctl.abort()
finish()
