// Seeds one company for the admin-dashboard suite BEFORE the API starts (PGlite allows one client at a time).
// Prints the ids the suite needs as JSON on stdout.
import pg from 'pg'
import bcrypt from 'bcryptjs'

const db = new pg.Client({ connectionString: process.env.DATABASE_URL })
await db.connect()
const { rows: [tenant] } = await db.query(
  `INSERT INTO tenants (name, slug, industry, country, state, city, address, default_currency, currency_locked, status)
   VALUES ('Dash Co', 'dash-co', 'Retail', 'Pakistan', 'Punjab', 'Lahore', 'x', 'PKR', true, 'active') RETURNING id`)
const tenantId = tenant.id
const hash = await bcrypt.hash('Adm1n!pass#2', 4)
await db.query(
  `INSERT INTO users (tenant_id, role_id, full_name, email, password_hash, is_active, password_set)
   VALUES ($1, 3, 'Dana Shah', 'dana@dash.example', $2, true, true)`, [tenantId, hash])

const branch = async (name) => (await db.query(`INSERT INTO branches (tenant_id, name) VALUES ($1, $2) RETURNING id`, [tenantId, name])).rows[0].id
const product = async (code, branchId, qty, reorder) => (await db.query(
  `INSERT INTO products (tenant_id, branch_id, type, item_code, name, scale, barcode, purchase_price, selling_price, quantity, reorder_point)
   VALUES ($1, $2, 'single', $3, $3, 'each', $3, 10, 20, $4, $5) RETURNING id`,
  [tenantId, branchId, code, qty, reorder])).rows[0].id
const stock = (branchId, productId, qty) => db.query(
  `INSERT INTO branch_inventory (tenant_id, branch_id, product_id, quantity) VALUES ($1, $2, $3, $4)`, [tenantId, branchId, productId, qty])
const sale = async (branchId, status, finalAmount, paid, returned) => (await db.query(
  `INSERT INTO sales (tenant_id, branch_id, sale_number, sold_at, subtotal, final_amount, paid_amount, return_amount, status, invoice_type)
   VALUES ($1, $2, $3, now(), $4, $4, $5, $6, $7, 'sale') RETURNING id`,
  [tenantId, branchId, `INV-${Math.random().toString(36).slice(2, 8)}`, finalAmount, paid, returned, status])).rows[0].id

// Alpha: 3 products (1 out, 1 low, 1 healthy). Beta: 1 healthy product. Gamma: no products.
const A = await branch('Alpha'), B = await branch('Beta'), G = await branch('Gamma')
await stock(A, await product('A-OUT', A, 0, 5), 0)
await stock(A, await product('A-LOW', A, 3, 5), 3)
const aOkId = await product('A-OK', A, 50, 5)
await stock(A, aOkId, 50)
const bOkId = await product('B-OK', B, 9, 5)
await stock(B, bOkId, 9)
// Alpha: 1000 + 1644 (paid 2000, change 356 handed back) + partial refund 500 with 100 returned. Beta: 300.
const saleA = await sale(A, 'completed', 1000, 1000, 0)
const saleA2 = await sale(A, 'completed', 1644, 2000, 356)
const saleA3 = await sale(A, 'partial_refund', 500, 500, 100)
const saleB = await sale(B, 'completed', 300, 300, 0)
// Till counters (POS tills) and the sales made on them. Alpha: Counter 1 and 2. Beta: Counter 1.
const counter = async (branchId, code, name) => (await db.query(`INSERT INTO pos_counters (tenant_id, branch_id, code, name) VALUES ($1, $2, $3, $4) RETURNING id`, [tenantId, branchId, code, name])).rows[0].id
const c1 = await counter(A, 'C1', 'Counter 1'), c2 = await counter(A, 'C2', 'Counter 2'), bc1 = await counter(B, 'B1', 'Counter 1')
await db.query(`UPDATE sales SET counter_id = $1 WHERE id = ANY($2::uuid[])`, [c1, [saleA, saleA3]])
await db.query(`UPDATE sales SET counter_id = $1 WHERE id = $2`, [c2, saleA2])
await db.query(`UPDATE sales SET counter_id = $1 WHERE id = $2`, [bc1, saleB])
// Line items: Alpha's first sale sold 2 units of A-OK for 1000; Beta's sale sold 1 unit of B-OK for 300.
await db.query(`INSERT INTO sale_items (tenant_id, sale_id, product_id, quantity, unit_price, line_total) VALUES ($1, $2, $3, 2, 500, 1000)`, [tenantId, saleA, aOkId])
await db.query(`INSERT INTO sale_items (tenant_id, sale_id, product_id, quantity, unit_price, line_total) VALUES ($1, $2, $3, 1, 300, 300)`, [tenantId, saleB, bOkId])

// Staff: Ali (Alpha, score 90) sold the first Alpha sale; Sara (Alpha, 70); Omar (Alpha, 50); Zed (Beta, 95).
// Company rank by score: Zed 1, Ali 2, Sara 3, Omar 4.
const { rows: [scale] } = await db.query(`INSERT INTO scoring_scale_versions (tenant_id, version_number) VALUES ($1, 1) RETURNING id`, [tenantId])
const staffMember = async (name, branchId, score) => {
  const { rows: [user] } = await db.query(
    `INSERT INTO users (tenant_id, role_id, full_name, email, password_hash, is_active, password_set)
     VALUES ($1, 3, $2, $3, $4, true, true) RETURNING id`, [tenantId, name, `${name.toLowerCase()}@dash.example`, hash])
  const { rows: [st] } = await db.query(
    `INSERT INTO staff (tenant_id, user_id, branch_id) VALUES ($1, $2, $3) RETURNING id`, [tenantId, user.id, branchId])
  await db.query(
    `INSERT INTO performance_evaluations (tenant_id, staff_id, branch_id, scale_version_id, total_score, rating_label)
     VALUES ($1, $2, $3, $4, $5, 'Good')`, [tenantId, st.id, branchId, scale.id, score])
  return st.id
}
const aliId = await staffMember('Ali', A, 90)
const saraId = await staffMember('Sara', A, 70)
await staffMember('Omar', A, 50)
await staffMember('Zed', B, 95)
await db.query(`UPDATE sales SET staff_id = $1 WHERE id = $2`, [aliId, saleA])
await db.query(`UPDATE sales SET staff_id = $1 WHERE id = $2`, [saraId, saleA2])

// Edge case for the range ranking: Old scored 99 forty days ago, so it counts only when the range covers that date.
const oldId = await staffMember('Old', A, 99)
await db.query(`UPDATE performance_evaluations SET scored_at = now() - interval '40 days' WHERE staff_id = $1`, [oldId])

// Pending branch-manager leave requests for the Admin to decide: one at Alpha, one at Beta.
const { rows: [dana] } = await db.query(`SELECT id FROM users WHERE tenant_id = $1 AND email = 'dana@dash.example'`, [tenantId])
const pendingLeave = async (branchId, reason) => (await db.query(
  `INSERT INTO leaves (tenant_id, leave_for, staff_id, branch_id, requested_by, start_date, end_date, reason, status)
   VALUES ($1, 'branch_manager', NULL, $2, $3, current_date + 5, current_date + 6, $4, 'pending') RETURNING id`,
  [tenantId, branchId, dana.id, reason])).rows[0].id
const L1 = await pendingLeave(A, 'Family event')
const L2 = await pendingLeave(B, 'Medical')

console.log(JSON.stringify({ tenantId, A, B, G, L1, L2 }))
await db.end()
