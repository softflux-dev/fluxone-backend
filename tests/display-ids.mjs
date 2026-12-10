// Display-ID migration check. Run on an EMPTY throwaway database (it applies every migration itself):
//   DATABASE_URL=postgresql://user:pass@127.0.0.1:5432/uid_test node tests/display-ids.mjs
// Set PGLITE=1 when the server is PGlite (it has no pgcrypto).
import fs from 'node:fs'
import path from 'node:path'
import pg from 'pg'

const dir = path.resolve(import.meta.dirname, '../database/migrations')
const c = new pg.Client({ connectionString: process.env.DATABASE_URL })
await c.connect()
if ((await c.query(`SELECT to_regclass('public.tenants') AS t`)).rows[0].t) {
  console.error('Refusing to run: this database already has tables. Use an empty one.'); process.exit(2)
}
const apply = async (f) => {
  let sql = fs.readFileSync(path.join(dir, f), 'utf8')
  if (process.env.PGLITE) sql = sql.replace(/CREATE EXTENSION[^;]*;/gi, '')
  await c.query(sql)
}
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()
const q = async (s, a) => (await c.query(s, a)).rows
let pass = 0, fail = 0
const ok = (cond, name) => { cond ? pass++ : fail++; console.log(cond ? 'PASS' : 'FAIL', name) }
const throws = async (name, s, a) => { try { await c.query(s, a); ok(false, name) } catch { ok(true, name) } }

// 1. Legacy data exists before the new migration runs
for (const f of files.filter((x) => x < '062')) await apply(f)
const mk = async (name) => (await q(`INSERT INTO tenants(name, slug) VALUES ($1, $2) RETURNING id`, [name, name.toLowerCase().replace(/\W+/g, '-')]))[0].id
const T1 = await mk('Flux One Traders'), T2 = await mk('Fluxy Mart'), T3 = await mk('Ab'), T4 = await mk('شركة النور')
const br = async (t, n) => (await q(`INSERT INTO branches(tenant_id, name, created_at) VALUES ($1,$2, now() - ($3 || ' days')::interval) RETURNING id`, [t, n, n.length]))[0].id
const B1 = await br(T1, 'Main branch')
// two Company Admins that exist before migration 067 (the newer one is inserted first on purpose)
await q(`INSERT INTO users(tenant_id, role_id, full_name, email, password_hash, created_at) VALUES ($1,3,'Newer','n@x.test','x', now() - interval '1 day'), ($1,3,'Older','o@x.test','x', now() - interval '5 days')`, [T1])
// created out of order on purpose: "Third" is oldest, "First" is newest
for (const [n, d] of [['First', 1], ['Second', 5], ['Third', 9]])
  await q(`INSERT INTO suppliers(tenant_id, company_name, branch_id, created_at) VALUES ($1,$2,$3, now() - ($4 || ' days')::interval)`, [T1, n, B1, d])
// a branch issued under the old 3-digit rule, on a company that already has a prefix
const T0 = await mk('Old Rule Co')
await q(`UPDATE tenants SET company_prefix='OLD' WHERE id=$1`, [T0])
const B0 = await br(T0, 'Legacy branch')
ok((await q(`SELECT display_id d FROM branches WHERE id=$1`, [B0]))[0].d === 'OLD-BRN-001', 'before: branch issued as OLD-BRN-001 (3 digits)')
const nullBefore = (await q(`SELECT count(*)::int n FROM suppliers WHERE display_id IS NULL`))[0].n
ok(nullBefore === 3, 'legacy suppliers start with no display ID')

// 2. New migration prefixes every company and numbers old rows oldest-first
for (const f of files.filter((x) => x >= '062' && x < '066')) await apply(f)
// a product issued under the old PRD series (on a company that already has a prefix) must be converted by 066
const TP = await mk('Prd Legacy Co'); await q(`UPDATE tenants SET company_prefix='PRD' WHERE id=$1`, [TP])
const pr = (t, code, b) => q(`INSERT INTO products(tenant_id, branch_id, type, item_code, name, scale, barcode) VALUES ($1,$3,'single',$2,'P','pcs',$2) RETURNING id, display_id`, [t, code, b])
const BP = await br(TP, 'Prd branch')
const P1 = (await pr(TP, 'LEGACY-1', BP))[0]
ok(P1.display_id === 'PRD-PRD-00001', 'before 066: product issued under the old PRD series')
for (const f of files.filter((x) => x >= '066')) await apply(f)
ok((await q(`SELECT display_id d FROM products WHERE id=$1`, [P1.id]))[0].d === 'PRD-ITM-00001', '066: old PRD product converted to ITM (PRD-ITM-00001)')
const pc = await q(`SELECT entity_type e, last_value v FROM uid_counters WHERE tenant_id=$1 AND entity_type IN ('PRD','ITM')`, [TP])
ok(pc.length === 1 && pc[0].e === 'ITM' && pc[0].v === 1, '066: product counter renamed PRD -> ITM, number kept')
ok((await pr(TP, 'LEGACY-2', BP))[0].display_id === 'PRD-ITM-00002', 'next product continues at ITM 00002 (no reuse)')
await throws('PRD product ID refused after 066', `UPDATE products SET display_id='PRD-PRD-00009' WHERE id=$1`, [P1.id])
ok((await q(`SELECT display_id d FROM branches WHERE id=$1`, [B0]))[0].d === 'OLD-BRN-00001', 'after: old 3-digit branch converted to OLD-BRN-00001')
const pre = Object.fromEntries((await q(`SELECT id, company_prefix p FROM tenants`)).map((r) => [r.id, r.p]))
ok(pre[T1] === 'FLU', 'Flux One Traders -> FLU')
ok(pre[T2] === 'FLX', 'Fluxy Mart -> FLX (FLU was taken)')
ok(pre[T3] === 'ABX', 'Short name "Ab" -> ABX')
ok(/^[A-Z]{3}$/.test(pre[T4]) && new Set(Object.values(pre)).size === Object.keys(pre).length, 'Name with no Latin letters still gets a unique prefix')
const sup = await q(`SELECT company_name, display_id FROM suppliers WHERE tenant_id=$1 ORDER BY display_id`, [T1])
ok(sup.map((s) => s.company_name).join() === 'Third,Second,First', 'old suppliers numbered oldest-first')
ok(sup[0].display_id === 'FLU-SUP-00001', 'first supplier is FLU-SUP-00001')
ok((await q(`SELECT display_id FROM branches WHERE id=$1`, [B1]))[0].display_id === 'FLU-BRN-00001', 'old branch numbered FLU-BRN-00001')
ok((await q(`SELECT count(*)::int n FROM suppliers WHERE display_id IS NULL`))[0].n === 0, 'no supplier left without an ID')
ok((await q(`SELECT backfill_all_display_ids() n`))[0].n === 0, 'running the backfill again changes nothing')
ok((await q(`SELECT display_id d FROM tenants WHERE id=$1`, [T1]))[0].d === 'FLU-CMP-00001', '067: existing company gets FLU-CMP-00001')
const adm = await q(`SELECT full_name n, display_id d FROM users WHERE tenant_id=$1 AND role_id=3 ORDER BY display_id`, [T1])
ok(adm.map((x) => `${x.n}:${x.d}`).join() === 'Older:FLU-ADM-00001,Newer:FLU-ADM-00002', '067: existing admins numbered oldest-first (FLU-ADM-00001, 00002)')
const tp = (await pr(T1, 'NEW-1', B1))[0]; const tp2 = (await pr(T1, 'NEW-2', B1))[0]
ok(tp.display_id === 'FLU-ITM-00001' && tp2.display_id === 'FLU-ITM-00002', 'Item Code / Item ID / SKU share one series: FLU-ITM-00001, 00002')

// 3. New records after the migration
const T5 = await mk('Egg Express')
ok((await q(`SELECT company_prefix p FROM tenants WHERE id=$1`, [T5]))[0].p === 'EGG', 'new company gets EGG automatically')
const B5 = await br(T5, 'Egg main')
const s5 = await q(`INSERT INTO suppliers(tenant_id, company_name, branch_id) VALUES ($1,'E1',$2) RETURNING display_id`, [T5, B5])
ok(s5[0].display_id === 'EGG-SUP-00001', 'EGG numbering starts at 1, independent of FLU')
const s1 = await q(`INSERT INTO suppliers(tenant_id, company_name, branch_id) VALUES ($1,'N',$2) RETURNING display_id`, [T1, B1])
ok(s1[0].display_id === 'FLU-SUP-00004', 'FLU continues at 00004 after the backfill')
const T6 = (await q(`INSERT INTO tenants(name, slug, company_prefix) VALUES ('Zed Co','zed','QQQ') RETURNING id`))[0].id
ok((await q(`SELECT company_prefix p FROM tenants WHERE id=$1`, [T6]))[0].p === 'QQQ', 'a prefix supplied on insert is kept')

// 4. Protections still hold
await throws('prefix cannot be changed', `UPDATE tenants SET company_prefix='ZZZ' WHERE id=$1`, [T1])
await throws('issued ID cannot be changed', `UPDATE suppliers SET display_id='FLU-SUP-09999' WHERE company_name='N'`)
const B7 = await br(T5, 'Egg two')
ok((await q(`SELECT display_id d FROM branches WHERE id=$1`, [B7]))[0].d === 'EGG-BRN-00002', 'new branch is EGG-BRN-00002 (5 digits)')
await throws('3-digit branch ID refused', `UPDATE branches SET display_id='EGG-BRN-009' WHERE id=$1`, [B7])
await throws('duplicate prefix refused', `INSERT INTO tenants(name, slug, company_prefix) VALUES ('Dup','dup','FLU')`)

console.log(`\n${pass} passed, ${fail} failed`)
await c.end()
process.exit(fail ? 1 : 0)
