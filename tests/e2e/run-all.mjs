// One command: throwaway Postgres + API per suite, run every suite, write RESULTS.md.
//   cd tests/e2e/pglite && npm install && cd .. && node run-all.mjs
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { NAMES } from './names.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '../..')
const PG_PORT = 54329, API_PORT = 5055
const DATABASE_URL = `postgresql://postgres:postgres@127.0.0.1:${PG_PORT}/postgres`
const SUITES = fs.readdirSync(here).filter((f) => /^\d\d-.*\.mjs$/.test(f)).sort()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const out = (f) => fs.openSync(path.join(here, f), 'w')
const baseEnv = {
  ...process.env, DATABASE_URL, PORT: String(API_PORT), NODE_ENV: 'test',
  // The backend's own .env may hold real keys: blank every outside service so nothing is sent or uploaded anywhere.
  SMTP_HOST: '', SMTP_USER: '', SMTP_PASS: '', REDIS_URL: '', // mail is stubbed: links/codes are printed in the API log
  CLOUDINARY_CLOUD_NAME: '', CLOUDINARY_API_KEY: '', CLOUDINARY_API_SECRET: '', // uploads go to local disk
  TWILIO_ACCOUNT_SID: '', TWILIO_AUTH_TOKEN: '',
}

async function waitFor(url, tries = 60) {
  for (let i = 0; i < tries; i++) { try { if ((await fetch(url)).ok) return true } catch { /* not up yet */ } await sleep(500) }
  return false
}
async function waitForPort(port, tries = 120) {
  for (let i = 0; i < tries; i++) {
    const up = await new Promise((r) => { const c = net.connect(port, '127.0.0.1', () => { c.destroy(); r(true) }); c.on('error', () => r(false)) })
    if (up) return
    await sleep(500)
  }
  throw new Error('Test database did not start')
}
const stop = (child) => child && !child.killed && spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) && child.kill()

async function runSuite(file) {
  const apiLog = path.join(here, 'api.log')
  const pgp = spawn(process.execPath, ['server.mjs'], { cwd: path.join(here, 'pglite'), stdio: ['ignore', out('pglite.log'), out('pglite.log')], env: baseEnv })
  try {
    await waitForPort(54329)
    let r = spawnSync(process.execPath, ['pglite/migrate.mjs'], { cwd: here, env: baseEnv, encoding: 'utf8' })
    let seed = ''
    if (file.startsWith('06-')) { // seeded before the API starts: PGlite takes one client at a time
      const sd = spawnSync(process.execPath, [path.join(here, 'pglite/seed-admin-dashboard.mjs')], { cwd: root, encoding: 'utf8', env: baseEnv })
      if (sd.status) throw new Error(sd.stderr)
      seed = sd.stdout.trim().split('\n').pop()
    }
    if (r.status) throw new Error(r.stdout + r.stderr)
    r = spawnSync(process.execPath, ['--import', pathToFileURL(path.join(here, 'pglite/single-connection.mjs')).href, 'database/seeds/superAdmin.seed.js'], {
      cwd: root, encoding: 'utf8', env: { ...baseEnv, SUPER_ADMIN_EMAIL: 'owner@fluxone.test', SUPER_ADMIN_PASSWORD: 'Sup3rAdmin!pass', SUPER_ADMIN_NAME: 'Platform Owner' } })
    if (r.status) throw new Error(r.stdout + r.stderr)
    const api = spawn(process.execPath, ['--import', pathToFileURL(path.join(here, 'pglite/single-connection.mjs')).href, 'index.js'], { cwd: root, env: baseEnv, stdio: ['ignore', out('api.log'), out('api.log')] })
    try {
      if (!(await waitFor(`http://127.0.0.1:${API_PORT}/api/health`))) throw new Error('API did not start: ' + fs.readFileSync(apiLog, 'utf8').slice(-600))
      const res = spawnSync(process.execPath, [file], { cwd: here, encoding: 'utf8', timeout: 180000, env: { ...baseEnv, APILOG: apiLog, API_URL: `http://127.0.0.1:${API_PORT}/api`, SUITE: file.replace(/^\d+-|\.mjs$/g, ''), RESULT_FILE: path.join(here, `result-${file}.json`), SEED: seed } })
      process.stdout.write((res.stdout || '') + (res.stderr || ''))
      return res.status === 0
    } finally { stop(api) }
  } finally { stop(pgp); await sleep(800) }
}

const started = new Date()
const results = []
for (const f of SUITES) { console.log(`\n=== ${f}`); await runSuite(f); const p = path.join(here, `result-${f}.json`); if (fs.existsSync(p)) results.push(JSON.parse(fs.readFileSync(p, 'utf8'))) }

const unit = spawnSync(process.execPath, ['--test', 'tests/superAdmin.test.mjs', 'tests/syncHub.test.mjs'], { cwd: root, encoding: 'utf8', timeout: 120000, env: { ...baseEnv } })
const unitPass = (unit.stdout.match(/^[#ℹ] pass (\d+)/m) || [])[1], unitFail = (unit.stdout.match(/^[#ℹ] fail (\d+)/m) || [])[1]

let md = `# Automated test results\n\nRun on ${started.toISOString()} against a throwaway in-memory Postgres (fresh database for every suite). Staging and production are never touched.\n\n`
let total = 0, failed = 0
for (const s of results) {
  const bad = s.cases.filter((c) => !c.pass); total += s.cases.length; failed += bad.length
  md += `## ${s.suite} — ${s.cases.length - bad.length}/${s.cases.length} passed\n\n| Area | Test case | Result |\n|---|---|---|\n`
  for (const c of s.cases) md += `| ${c.section || 'Setup'} | ${(NAMES[c.name] || (c.name.startsWith('history Change') ? 'History records submitted, cancelled and approved requests with the right role' : c.name)).replace(/\|/g, '/')} | ${c.pass ? 'PASS' : '**FAIL**'} |\n`
  md += '\n'
}
md += `## Unit tests (validators, email templates, HTTP smoke, live-push hub)\n\n${unitPass ?? '?'} passed, ${unitFail ?? '?'} failed.\n\n**Totals: ${total + Number(unitPass || 0) - failed} passed, ${failed + Number(unitFail || 0)} failed.**\n`
fs.writeFileSync(path.join(here, 'RESULTS.md'), md)
console.log(`\nWrote tests/e2e/RESULTS.md — ${total - failed}/${total} end-to-end cases passed, unit ${unitPass}/${Number(unitPass) + Number(unitFail)}`)
process.exit(failed || Number(unitFail) ? 1 : 0)
