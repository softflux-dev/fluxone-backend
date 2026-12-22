import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import pg from 'pg'
import { productHistorySchema } from '../src/modules/inventory-manager/products/product.validator.js'

const id = '14865286-4fa1-4aeb-b24b-4b502c632215'

test('history accepts issued-ID resolution results and validates cursor and direction', () => {
  const parse = query => productHistorySchema.safeParse({ params: { id }, query })
  assert.equal(parse({}).data.query.order, 'newest')
  assert.equal(parse({ order: 'oldest', cursor: '1234' }).success, true)
  for (const query of [{ cursor: '-1' }, { cursor: '1.5' }, { order: 'invalid' }]) {
    assert.equal(parse(query).success, false)
  }
})

test('history pagination keeps tenant, branch and SKU comparison scoped', async t => {
  process.env.DATABASE_URL ||= 'postgres://localhost/unused'
  const { pool } = await import('../src/config/db.js')
  const { readProductHistory } = await import('../src/modules/inventory-manager/products/product.history.js')
  const rows = Array.from({ length: 21 }, (_, i) => ({ eventId: String(i + 1) }))
  const query = t.mock.method(pool, 'query', async () => ({ rows }))
  const result = await readProductHistory('company', id, 'branch', { order: 'oldest' })
  assert.equal(result.items.length, 20)
  assert.equal(result.nextCursor, '20')
  const [sql, args] = query.mock.calls[0].arguments
  assert.deepEqual(args, ['company', id, 'branch', null, 21])
  assert.match(sql, /h.tenant_id = \$1/)
  assert.match(sql, /h.branch_id = \$3/)
  assert.match(sql, /prev.product_id = h.product_id/)
  assert.match(sql, /ORDER BY h.id ASC/)
  rows.length = 0
  const end = await readProductHistory('company', id, 'branch', { order: 'newest', cursor: '20' })
  assert.equal(end.nextCursor, null)
  assert.match(query.mock.calls[1].arguments[0], /h.id < \$4/)
})

// Only run against an explicit, disposable PostgreSQL test database.
test('migration captures committed state, tax edits, stock and no-op writes', {
  skip: !process.env.PRODUCT_HISTORY_TEST_DATABASE_URL,
}, async () => {
  const client = new pg.Client({ connectionString: process.env.PRODUCT_HISTORY_TEST_DATABASE_URL })
  await client.connect()
  try {
    await client.query(`BEGIN;
      CREATE SCHEMA history_fixture;
      SET LOCAL search_path TO history_fixture;
      CREATE TABLE tenants(id uuid PRIMARY KEY);
      CREATE TABLE products(id uuid, tenant_id uuid, parent_id uuid, branch_id uuid, category_id uuid,
        subcategory_id uuid, last_purchase_supplier_id uuid, current_purchase_supplier_id uuid,
        offer_id uuid, discount_percent numeric, selling_price numeric, quantity numeric, updated_at timestamptz);
      CREATE TABLE product_taxes(tenant_id uuid, product_id uuid, tax_id uuid);
      CREATE TABLE taxes(id uuid, tenant_id uuid, rate_percent numeric, name text);
      CREATE TABLE categories(id uuid, tenant_id uuid, name text);
      CREATE TABLE offers(id uuid, tenant_id uuid, name text, percent numeric);
      CREATE TABLE suppliers(id uuid, tenant_id uuid, company_name text);
      CREATE TABLE bundle_items(tenant_id uuid, bundle_id uuid, item_id uuid, quantity numeric);
      CREATE TABLE product_variant_options(id uuid, tenant_id uuid, product_id uuid, sort_order int);
      INSERT INTO tenants VALUES (gen_random_uuid());
      INSERT INTO products(id,tenant_id,selling_price) SELECT gen_random_uuid(),id,20 FROM tenants;`)
    await client.query(await readFile(new URL('../database/migrations/073_product_history.sql', import.meta.url), 'utf8'))
    await client.query(`
      INSERT INTO products(id,tenant_id,selling_price) SELECT '${id}',id,120 FROM tenants;
      INSERT INTO taxes SELECT gen_random_uuid(),id,30,'VAT' FROM tenants;
      INSERT INTO product_taxes SELECT tenant_id,'${id}',id FROM taxes;
      SET CONSTRAINTS ALL IMMEDIATE;
      UPDATE products SET updated_at=now();
      UPDATE products SET quantity=5 WHERE id='${id}';
      UPDATE taxes SET rate_percent=10;`)
    const { rows } = await client.query('SELECT event,snapshot FROM product_history ORDER BY id')
    assert.deepEqual(rows.map(row => row.event), ['baseline','created','updated','updated'])
    assert.equal(rows[1].snapshot.final_price, 156)
    assert.equal(rows[2].snapshot.quantity, 5)
    assert.equal(rows[3].snapshot.final_price, 132)
  } finally {
    await client.query('ROLLBACK')
    await client.end()
  }
})
