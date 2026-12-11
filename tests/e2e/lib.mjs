// Shared helpers for the end-to-end suites. Every ok() call is one recorded test case.
import fs from 'node:fs'

export const API = process.env.API_URL || 'http://127.0.0.1:5055/api'
export const APILOG = process.env.APILOG
export const SUITE = process.env.SUITE || 'suite'
export const cases = []
let section = ''

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const log = () => fs.readFileSync(APILOG, 'utf8')
export const group = (name) => { section = name; console.log(`# ${name}`) }
export const ok = (condition, name) => {
  cases.push({ section, name: String(name).split(/ [[{]/)[0].trim(), pass: !!condition })
  if (!condition) console.log('  FAIL:', name)
}
export async function call(method, path, body, token) {
  const r = await fetch(API + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  let j = null
  try { j = await r.json() } catch { /* empty body */ }
  return { s: r.status, j, d: j?.data, e: j?.error }
}
// Newest set-password link the API "emailed" (stub mailer prints it in the API log).
export const lastInviteToken = () => decodeURIComponent(log().match(/Stub set-password link (\S+)/g).pop().split(' ').pop().split('token=')[1])

export function finish() {
  const failed = cases.filter((c) => !c.pass).length
  fs.writeFileSync(process.env.RESULT_FILE || `result-${SUITE}.json`, JSON.stringify({ suite: SUITE, cases }, null, 2))
  console.log(`\n${cases.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}
