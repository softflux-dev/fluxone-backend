import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const { default: pg } = await import(pathToFileURL(path.join(root, 'node_modules/pg/lib/index.js')).href)
const dir = path.join(root, 'database/migrations')
const c = new pg.Client({ connectionString: process.env.DATABASE_URL })
await c.connect()
// Record history the way database/migrate.js does, otherwise the API's own startup guard refuses a database with tables and no history.
await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (filename TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())')
for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
  // PGlite has no pgcrypto; gen_random_uuid() is built in, so extension lines are skipped here only.
  const sql = fs.readFileSync(path.join(dir, f), 'utf8').replace(/CREATE EXTENSION[^;]*;/gi, '')
  try { await c.query(sql); await c.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [f]) } catch (e) { console.error('MIGRATION FAILED', f, e.message); process.exit(1) }
}
await c.end()
console.log('migrations ok')
