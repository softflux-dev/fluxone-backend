// Creates (or resets) the platform Super Admin from env — no credentials live in the repo.
//   SUPER_ADMIN_EMAIL=... SUPER_ADMIN_PASSWORD=... [SUPER_ADMIN_NAME=...] npm run seed:super-admin
import bcrypt from 'bcryptjs'
import { BCRYPT_COST } from '../../src/config/constants.js'
import { pool, query } from '../../src/config/db.js'

const email = process.env.SUPER_ADMIN_EMAIL?.trim()
const password = process.env.SUPER_ADMIN_PASSWORD
const name = process.env.SUPER_ADMIN_NAME?.trim() || 'Super Admin'

try {
  if (!email || !password || password.length < 8) {
    throw new Error('Set SUPER_ADMIN_EMAIL and SUPER_ADMIN_PASSWORD (min 8 characters).')
  }
  const hash = await bcrypt.hash(password, BCRYPT_COST)
  await query(
    `INSERT INTO super_admins (full_name, email, password_hash) VALUES ($1, $2, $3)
     ON CONFLICT (lower(email)) DO UPDATE SET password_hash = EXCLUDED.password_hash, is_active = true`,
    [name, email, hash],
  )
  console.log(`Super Admin ready: ${email}`)
} catch (err) {
  console.error(err.message)
  process.exitCode = 1
} finally {
  await pool.end()
}
