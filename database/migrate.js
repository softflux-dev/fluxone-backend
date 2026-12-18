import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { pool, query } from '../src/config/db.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const migrationsDir = path.join(__dirname, 'migrations')

// One fixed key for the whole database: only one process migrates at a time.
const MIGRATION_LOCK_KEY = 727_001

export async function runMigrations() {
  // Session-level advisory lock on one connection: other starting instances wait here,
  // then re-read schema_migrations and skip whatever this instance already applied.
  const client = await pool.connect()
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY])

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `)

    const files = fs
      .readdirSync(migrationsDir)
      .filter((file) => file.endsWith('.sql'))
      .sort()

    const { rows: applied } = await client.query(`SELECT filename FROM schema_migrations`)
    const done = new Set(applied.map((row) => row.filename))

    // A database that already has tables but no migration history cannot be baselined
    // automatically: marking every file as applied would also skip migrations that are
    // genuinely new. Stop and let a person record what was applied.
    if (!done.size) {
      const { rows } = await client.query(`SELECT to_regclass('public.inventory_ledger') IS NOT NULL AS "hasSchema"`)
      if (rows[0]?.hasSchema) {
        throw new Error(
          'This database has tables but an empty schema_migrations table. Insert a row for every migration file ' +
            'that was already applied (see database/migrations), then restart.',
        )
      }
    }

    let ran = 0
    for (const file of files) {
      if (done.has(file)) continue
      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8')
      await client.query(sql)
      await client.query(`INSERT INTO schema_migrations (filename) VALUES ($1)`, [file])
      ran += 1
    }

    console.log(ran ? `Migrations complete (${ran} new)` : 'Migrations complete (nothing pending)')
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]).catch(() => {})
    client.release()
  }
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
