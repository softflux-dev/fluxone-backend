// One-time correction for old sales.
//
// Before the POS fix, the change handed back to the customer was stored as the sale's return amount.
// This script clears that value on completed sales, but only where it provably is the change:
//   return_amount = paid_amount - final_amount   (and the sale is completed, not a refund).
// Partial refunds and any sale that does not match the pattern are left alone and listed.
//
// Usage (run from the backend folder, with DATABASE_URL set):
//   node database/maintenance/fix-change-stored-as-return.mjs            dry run, changes nothing
//   node database/maintenance/fix-change-stored-as-return.mjs --apply    backs up, then updates
//
// Before --apply the affected rows are copied to table sales_return_fix_backup (old value kept),
// and the whole update runs in one transaction.

import pg from 'pg'

const apply = process.argv.includes('--apply')
const db = new pg.Client({ connectionString: process.env.DATABASE_URL })

const MATCHES_CHANGE = `
  status = 'completed'
  AND return_amount > 0
  AND paid_amount IS NOT NULL
  AND round(paid_amount - final_amount, 2) = round(return_amount, 2)
`

try {
  await db.connect()

  const { rows: [summary] } = await db.query(`
    SELECT
      count(*) FILTER (WHERE ${MATCHES_CHANGE})::int AS "toFix",
      COALESCE(sum(return_amount) FILTER (WHERE ${MATCHES_CHANGE}), 0)::numeric AS "amountToClear",
      count(*) FILTER (WHERE status = 'completed' AND return_amount > 0 AND NOT (${MATCHES_CHANGE}))::int AS "leftAlone"
    FROM sales
  `)
  console.log(`Sales to correct: ${summary.toFix} (change stored as return, total ${summary.amountToClear})`)
  console.log(`Completed sales with a return that does not match the change pattern (left alone): ${summary.leftAlone}`)

  const { rows: sample } = await db.query(`
    SELECT sale_number AS "saleNumber", final_amount AS "total", paid_amount AS "paid", return_amount AS "storedReturn"
    FROM sales WHERE ${MATCHES_CHANGE} ORDER BY sold_at LIMIT 10
  `)
  if (sample.length) console.table(sample)

  if (!apply) {
    console.log('Dry run only. Nothing was changed. Re-run with --apply after review.')
    process.exit(0)
  }

  await db.query('BEGIN')
  await db.query(`
    CREATE TABLE IF NOT EXISTS sales_return_fix_backup AS
    SELECT id, tenant_id, return_amount AS old_return_amount, now() AS backed_up_at
    FROM sales WHERE ${MATCHES_CHANGE}
  `)
  const { rowCount } = await db.query(`
    UPDATE sales SET return_amount = 0 WHERE ${MATCHES_CHANGE}
  `)
  await db.query('COMMIT')
  console.log(`Corrected ${rowCount} sales. Old values are in sales_return_fix_backup.`)
} catch (err) {
  await db.query('ROLLBACK').catch(() => {})
  console.error('Correction failed, nothing was changed:', err.message)
  process.exitCode = 1
} finally {
  await db.end()
}
