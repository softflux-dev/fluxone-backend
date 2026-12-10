// Consistency check for ALL display-ID series (run on an EMPTY throwaway DB; applies every migration itself):
//   DATABASE_URL=postgresql://... PGLITE=1 node tests/display-ids-all.mjs
import fs from 'node:fs'
import path from 'node:path'
import pg from 'pg'

const dir = path.resolve(import.meta.dirname, '../database/migrations')
const c = new pg.Client({ connectionString: process.env.DATABASE_URL })
await c.connect()
if ((await c.query(`SELECT to_regclass('public.tenants') AS t`)).rows[0].t) { console.error('Refusing: database not empty'); process.exit(2) }
for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
  let sql = fs.readFileSync(path.join(dir, f), 'utf8')
  if (process.env.PGLITE) sql = sql.replace(/CREATE EXTENSION[^;]*;/gi, '')
  await c.query(sql)
}
const q = async (s, a) => (await c.query(s, a)).rows
let pass = 0, fail = 0
const ok = (cond, name) => { cond ? pass++ : fail++; console.log(cond ? 'PASS' : 'FAIL', name) }

// The standard from the QA proposal: prefix per entity, 5 digits, ITM shared by products.
const EXPECT = { BRN: 'branches', ITM: 'products', LEV: 'leaves', POL: 'policies', SUP: 'suppliers', ORD: 'purchase_orders', STF: 'staff', SAL: 'sales', OFF: 'offers', RES: 'branch_hardware' }
const ents = await q(`SELECT * FROM display_uid_entities()`)
ok(ents.length === Object.keys(EXPECT).length, `entity list has exactly the ${Object.keys(EXPECT).length} QA prefixes`)
ok(ents.every((e) => EXPECT[e.entity_type] === e.table_name), 'every prefix maps to the QA entity table')
ok(ents.every((e) => e.digits === 5), 'every series is 5 digits')
ok(!ents.some((e) => e.entity_type === 'PRD'), 'no leftover PRD series')

const T = (await q(`INSERT INTO tenants(name, slug) VALUES ('Alpha Retail','alpha-retail') RETURNING id, company_prefix`))[0]
const T2 = (await q(`INSERT INTO tenants(name, slug) VALUES ('Beta Foods','beta-foods') RETURNING id, company_prefix`))[0]
ok(T.company_prefix === 'ALP' && T2.company_prefix === 'BET', 'company codes come from the name (ALP, BET)')

for (const e of ents) {
  const t = e.table_name
  const cols = (await q(`SELECT column_name FROM information_schema.columns WHERE table_name=$1 AND column_name IN ('display_id','legacy_id')`, [t])).map((r) => r.column_name)
  ok(cols.includes('display_id') && cols.includes('legacy_id'), `${e.entity_type}: ${t} has display_id and legacy_id`)
  ok((await q(`SELECT 1 FROM pg_indexes WHERE tablename=$1 AND indexdef ILIKE '%UNIQUE%' AND indexdef ILIKE '%display_id%'`, [t])).length > 0
     || (await q(`SELECT 1 FROM pg_constraint WHERE conrelid=$1::regclass AND contype='u' AND pg_get_constraintdef(oid) ILIKE '%display_id%'`, [t])).length > 0, `${e.entity_type}: display_id is unique`)
  ok((await q(`SELECT 1 FROM pg_trigger WHERE tgrelid=$1::regclass AND tgname IN ('set_display_uid','suppliers_set_display_id') AND NOT tgisinternal`, [t])).length === 1, `${e.entity_type}: issue trigger present`)
  const a = (await q(`SELECT allocate_display_id($1,$2) v`, [T.id, e.entity_type]))[0].v
  const b = (await q(`SELECT allocate_display_id($1,$2) v`, [T.id, e.entity_type]))[0].v
  const o = (await q(`SELECT allocate_display_id($1,$2) v`, [T2.id, e.entity_type]))[0].v
  ok(a === `ALP-${e.entity_type}-00001` && b === `ALP-${e.entity_type}-00002`, `${e.entity_type}: consecutive ${a}, ${b}`)
  ok(o === `BET-${e.entity_type}-00001` && /^[A-Z]{3}-[A-Z]{3}-\d{5}$/.test(o), `${e.entity_type}: second company counts independently (${o}), format ok`)
}

// Company ID and Company Admin ID use the same CCC-PPP-NNNNN format
const cid = (await q(`SELECT display_id d FROM tenants WHERE id=$1`, [T.id]))[0].d
ok(cid === 'ALP-CMP-00001' && /^[A-Z]{3}-CMP-\d{5}$/.test(cid), 'company ID is ALP-CMP-00001')
const mkAdmin = async (t, email) => (await q(`INSERT INTO users(tenant_id, role_id, full_name, email, password_hash) VALUES ($1,3,'A',$2,'x') RETURNING display_id d`, [t, email]))[0].d
const a1 = await mkAdmin(T.id, 'a1@x.test'), a2 = await mkAdmin(T.id, 'a2@x.test'), b1 = await mkAdmin(T2.id, 'b1@x.test')
ok(a1 === 'ALP-ADM-00001' && a2 === 'ALP-ADM-00002' && b1 === 'BET-ADM-00001', 'admin IDs are consecutive per company')
const staffUser = (await q(`INSERT INTO users(tenant_id, role_id, full_name, email, password_hash) VALUES ($1,4,'S','s@x.test','x') RETURNING display_id d`, [T.id]))[0].d
ok(staffUser === null, 'only Company Admins get an ADM ID')
let ch = ''; try { await c.query(`UPDATE users SET display_id='ALP-ADM-09999' WHERE email='a1@x.test'`) } catch { ch = 'blocked' }
ok(ch === 'blocked', 'an issued admin ID cannot be changed')
ch = ''; try { await c.query(`UPDATE tenants SET display_id='ALP-CMP-00002' WHERE id=$1`, [T.id]) } catch { ch = 'blocked' }
ok(ch === 'blocked', 'an issued company ID cannot be changed')

// 99,999 limit: a clear error, not a wrong number
await q(`UPDATE uid_counters SET last_value = 99999 WHERE tenant_id=$1 AND entity_type='BRN'`, [T.id])
let code = ''
try { await c.query(`SELECT allocate_display_id($1,'BRN')`, [T.id]) } catch (e) { code = e.code }
ok(code === 'PUID1', 'at 99,999 the next ID raises the limit error (PUID1)')
ok((await q(`SELECT allocate_display_id($1,'SUP') v`, [T.id]))[0].v === 'ALP-SUP-00003', 'other series keep working after one hits the limit')

console.log(`\n${pass} passed, ${fail} failed`)
await c.end()
process.exit(fail ? 1 : 0)
