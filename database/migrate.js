import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { pool, query } from '../src/config/db.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const migrationsDir = path.join(__dirname, 'migrations')

async function ensureMigrationsTable() {
  await query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `)
}

export async function runMigrations() {
  await ensureMigrationsTable()

  const files = fs
    .readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .sort()

  const { rows: applied } = await query(`SELECT filename FROM schema_migrations`)
  const done = new Set(applied.map((row) => row.filename))

  // A database that already has tables but no migration history cannot be baselined
  // automatically: marking every file as applied would also skip migrations that are
  // genuinely new. Stop and let a person record what was applied.
  if (!done.size) {
    const { rows } = await query(`SELECT to_regclass('public.inventory_ledger') IS NOT NULL AS "hasSchema"`)
    if (rows[0]?.hasSchema) {
      throw new Error(
        'This database has tables but an empty schema_migrations table. Insert a row for every migration file ' +
          'that was already applied (see database/migrations), then restart.',
      )
    }
  }

  let ran = 0
  for (const file of files) {
    if (done.has(file)) {
      // console.log(`Skip ${file} (already applied)`)
      continue
    }
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8')
    // console.log(`Running ${file}`)
    await query(sql)
    await query(`INSERT INTO schema_migrations (filename) VALUES ($1)`, [file])
    ran += 1
  }

  console.log(ran ? `Migrations complete (${ran} new)` : 'Migrations complete (nothing pending)')
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isCli) {
  runMigrations()
    .catch(async (error) => {
      console.error(error)
      process.exitCode = 1
    })
    .finally(async () => {
      await pool.end()
    })
}
