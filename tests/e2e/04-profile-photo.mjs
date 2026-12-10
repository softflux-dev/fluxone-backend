import { ok, call, sleep, group, finish, lastInviteToken, API } from './lib.mjs'
process.env.SUITE ||= 'profile-photo'

const T = (await call('POST', '/super-admin/auth/login', { email: 'owner@fluxone.test', password: 'Sup3rAdmin!pass' })).d.token
await call('POST', '/super-admin/companies', { name: 'Img Co', industry: 'Retail', currency: 'PKR', country: 'Pakistan', state: 'Punjab', city: 'Lahore', address: 'x', description: 'd', adminName: 'Iman', adminEmail: 'iman@img.example', adminPhone: '+923001234567', adminDesignation: 'Owner' }, T)
await sleep(300)
await call('POST', '/auth/set-password', { token: lastInviteToken(), password: 'Adm1n!pass#1' })
const A = (await call('POST', '/auth/login', { id: 'iman@img.example', password: 'Adm1n!pass#1' })).d
const AT = A.token || A.accessToken
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const upload = async (buf, type, name) => {
  const f = new FormData(); f.append('image', new Blob([buf], { type }), name)
  const r = await fetch(API + '/admin/profile-requests/image', { method: 'POST', headers: { authorization: `Bearer ${AT}` }, body: f })
  return { s: r.status, j: await r.json() }
}

group('Profile photo upload')
ok((await upload(Buffer.from('not an image'), 'image/png', 'x.png')).s >= 400, 'A file that only claims to be a PNG is rejected')
ok((await upload(Buffer.from('%PDF-1.4'), 'application/pdf', 'x.pdf')).s >= 400, 'A PDF is rejected')
const good = await upload(png, 'image/png', 'a.png')
ok(good.s === 200 && !!good.j.data.url, 'A real PNG uploads and returns a URL')
ok((await call('POST', '/admin/profile-requests', { fields: { image: { to: 'javascript:alert(1)', reason: 'new photo' } } }, AT)).s === 422, 'A non-URL value for the photo is rejected')

group('Photo change request is reviewed')
const S = await call('POST', '/admin/profile-requests', { fields: { image: { to: good.j.data.url, reason: 'New photo' } } }, AT)
ok(S.s === 201, 'Photo change request is submitted')
ok((await call('POST', `/super-admin/requests/${S.d.id}/approve`, null, T)).s === 200, 'Super Admin approves it')
const me = await call('POST', '/auth/login', { id: 'iman@img.example', password: 'Adm1n!pass#1' })
ok(!!(me.d?.user?.imageUrl || me.d?.imageUrl), 'The approved photo shows on the admin profile at next sign-in')
finish()
