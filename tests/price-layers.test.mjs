// Batch price layers: stock-in / sale / price edit behaviour against a real Postgres.
// Run against a THROWAWAY database only:
//   DATABASE_URL=postgres://...@127.0.0.1:5433/fluxone_throwaway node --test tests/price-layers.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { pool } from '../src/config/db.js'
import { applyPriceLayersForMovement } from '../src/modules/inventory-manager/control/priceLayers.js'
import { syncOpenLayersToPrice } from '../src/modules/inventory-manager/control/layerPrice.js'

const TENANT = '33333333-3333-3333-3333-333333333333'
const rnd = () => Math.random().toString(36).slice(2, 10)

async function setToggle(enabled) {
  await pool.query('UPDATE tenants SET price_requires_stock_utilized = $2 WHERE id = $1', [TENANT, enabled])
}

async function makeProduct() {
  const { rows: b } = await pool.query(
    `INSERT INTO branches (tenant_id, name) VALUES ($1, $2) RETURNING id`,
    [TENANT, `T-branch-${rnd()}`],
  )
  const { rows } = await pool.query(
    `INSERT INTO products (tenant_id, type, item_code, name, scale, barcode, branch_id, quantity, purchase_price, selling_price)
     VALUES ($1, 'single', $2, $3, 'pcs', $4, $5, 0, 0, 0) RETURNING id`,
    [TENANT, `T-${rnd()}`, `Test item ${rnd()}`, `B-${rnd()}`, b[0].id],
  )
  return { productId: rows[0].id, branchId: b[0].id }
}

async function cleanup(productId, branchId) {
  await pool.query('DELETE FROM product_price_layers WHERE product_id = $1', [productId])
  await pool.query('DELETE FROM inventory_ledger WHERE product_id = $1', [productId])
  await pool.query('DELETE FROM products WHERE id = $1', [productId])
  await pool.query('DELETE FROM branches WHERE id = $1', [branchId])
}

// Mirrors the real caller order: on-hand is written first, then the layer logic runs.
async function stockIn(productId, qty, sell, cost) {
  const client = await pool.connect()
  try {
    await client.query('UPDATE products SET quantity = quantity + $2 WHERE id = $1', [productId, qty])
    await applyPriceLayersForMovement(client, TENANT, {
      productId, delta: qty, sellingPrice: sell, purchasePrice: cost,
    })
  } finally { client.release() }
}

async function sell(productId, qty) {
  const client = await pool.connect()
  try {
    await client.query('UPDATE products SET quantity = quantity - $2 WHERE id = $1', [productId, qty])
    await applyPriceLayersForMovement(client, TENANT, { productId, delta: -qty })
  } finally { client.release() }
}

async function layers(productId) {
  const { rows } = await pool.query(
    `SELECT quantity_remaining::int AS qty, selling_price::float AS sell, purchase_price::float AS cost
     FROM product_price_layers WHERE product_id = $1 ORDER BY created_at, id`,
    [productId],
  )
  return rows
}

async function product(productId) {
  const { rows } = await pool.query(
    `SELECT selling_price::float AS sell, purchase_price::float AS cost FROM products WHERE id = $1`,
    [productId],
  )
  return rows[0]
}

async function withToggle(enabled, fn) {
  const { rows } = await pool.query('SELECT price_requires_stock_utilized AS v FROM tenants WHERE id = $1', [TENANT])
  const original = rows[0].v
  await setToggle(enabled)
  try { await fn() } finally { await setToggle(original) }
}

// ---- Conflict 1: stock-in with a new cost while toggle is OFF ----
test('toggle OFF: a new stock-in cost must NOT rewrite the cost of older batches', async () => {
  await withToggle(false, async () => {
    const { productId, branchId } = await makeProduct()
    try {
      await stockIn(productId, 10, 100, 50)
      await stockIn(productId, 5, 150, 80)
      const [old, fresh] = await layers(productId)
      assert.equal(old.cost, 50, 'old batch cost was rewritten')
      assert.equal(fresh.cost, 80)
    } finally { await cleanup(productId, branchId) }
  })
})

// ---- Toggle OFF selling price applies to all stock (intended, must keep working) ----
test('toggle OFF: a new selling price applies to all open batches (intended)', async () => {
  await withToggle(false, async () => {
    const { productId, branchId } = await makeProduct()
    try {
      await stockIn(productId, 10, 100, 50)
      await stockIn(productId, 5, 150, 80)
      const [old] = await layers(productId)
      assert.equal(old.sell, 150)
    } finally { await cleanup(productId, branchId) }
  })
})

// ---- Toggle ON: old stock keeps its price, new batch gets the new price (existing behaviour) ----
test('toggle ON: old batch keeps price and cost; new batch gets new price and cost', async () => {
  await withToggle(true, async () => {
    const { productId, branchId } = await makeProduct()
    try {
      await stockIn(productId, 10, 100, 50)
      await stockIn(productId, 5, 150, 80)
      const [old, fresh] = await layers(productId)
      assert.deepEqual([old.sell, old.cost], [100, 50])
      assert.deepEqual([fresh.sell, fresh.cost], [150, 80])
      assert.equal((await product(productId)).sell, 100, 'product price must stay at old price while old stock remains')
    } finally { await cleanup(productId, branchId) }
  })
})

// ---- Sale consumes oldest batch first; product takes the front batch's price and cost ----
test('sale is FIFO: oldest batch sold first, product follows the front batch', async () => {
  await withToggle(true, async () => {
    const { productId, branchId } = await makeProduct()
    try {
      await stockIn(productId, 10, 100, 50)
      await stockIn(productId, 5, 150, 80)
      await sell(productId, 10)
      const [front] = (await layers(productId)).filter((l) => l.qty > 0)
      assert.equal(front.qty, 5)
      assert.deepEqual([front.sell, front.cost], [150, 80])
      assert.deepEqual([(await product(productId)).sell, (await product(productId)).cost], [150, 80])
    } finally { await cleanup(productId, branchId) }
  })
})

// ---- Conflict 3 / POS-sync / reject: price push overwrites open batches (toggle OFF = intended) ----
test('syncOpenLayersToPrice rewrites selling price of open batches but never their cost', async () => {
  await withToggle(false, async () => {
    const { productId, branchId } = await makeProduct()
    try {
      await stockIn(productId, 10, 100, 50)
      const client = await pool.connect()
      try { await syncOpenLayersToPrice(client, TENANT, productId, 120) } finally { client.release() }
      const [b] = await layers(productId)
      assert.equal(b.sell, 120)
      assert.equal(b.cost, 50)
    } finally { await cleanup(productId, branchId) }
  })
})

// POS explicit price update ignores the toggle: open stock gets the new price in BOTH modes; cost untouched.
for (const enabled of [true, false]) {
  test(`POS price update applies to open batches regardless of toggle (toggle=${enabled})`, async () => {
    await withToggle(enabled, async () => {
      const { productId, branchId } = await makeProduct()
      try {
        await stockIn(productId, 10, 100, 50)
        const client = await pool.connect()
        try { await syncOpenLayersToPrice(client, TENANT, productId, 130) } finally { client.release() }
        const [b] = await layers(productId)
        assert.equal(b.sell, 130)
        assert.equal(b.cost, 50)
      } finally { await cleanup(productId, branchId) }
    })
  })
}

// ---- Batch cost tracking (conflicts 6 and 7) ----
async function ledgerRow(productId, movement, qty) {
  const { rows } = await pool.query(
    `INSERT INTO inventory_ledger (tenant_id, product_id, movement_type, quantity, scale)
     VALUES ($1, $2, $3, $4, 'unit') RETURNING id`,
    [TENANT, productId, movement, qty],
  )
  return rows[0].id
}

async function stockInTagged(productId, ledgerId, qty, sell, cost) {
  const client = await pool.connect()
  try {
    await client.query('UPDATE products SET quantity = quantity + $2 WHERE id = $1', [productId, qty])
    await applyPriceLayersForMovement(client, TENANT, {
      productId, delta: qty, sellingPrice: sell, purchasePrice: cost, sourceLedgerId: ledgerId,
    })
  } finally { client.release() }
}

async function removeUnits(productId, qty, preferLedgerId = null) {
  const client = await pool.connect()
  try {
    await client.query('UPDATE products SET quantity = quantity - $2 WHERE id = $1', [productId, qty])
    const r = await applyPriceLayersForMovement(client, TENANT, { productId, delta: -qty, preferLedgerId })
    return r?.unitCost
  } finally { client.release() }
}

test('a sale reports the average cost of the batches it consumed', async () => {
  await withToggle(true, async () => {
    const { productId, branchId } = await makeProduct()
    try {
      await stockInTagged(productId, await ledgerRow(productId, 'in', 10), 10, 100, 50)
      await stockInTagged(productId, await ledgerRow(productId, 'in', 5), 5, 150, 80)
      // 10 units at 50 + 2 units at 80 = 660 / 12 = 55
      assert.equal(await removeUnits(productId, 12), 55)
    } finally { await cleanup(productId, branchId) }
  })
})

test('a reversal takes units back from the batch its stock-in created, not the oldest batch', async () => {
  await withToggle(true, async () => {
    const { productId, branchId } = await makeProduct()
    try {
      const a = await ledgerRow(productId, 'in', 10)
      const b = await ledgerRow(productId, 'in', 10)
      await stockInTagged(productId, a, 10, 100, 50)
      await stockInTagged(productId, b, 10, 100, 80)
      await removeUnits(productId, 5) // sale: 5 from A (oldest)
      await removeUnits(productId, 10, b) // reverse B's stock-in
      const left = (await layers(productId)).filter((l) => l.qty > 0)
      assert.equal(left.length, 1, 'only A should still have stock')
      assert.equal(left[0].qty, 5)
      assert.equal(left[0].cost, 50)
    } finally { await cleanup(productId, branchId) }
  })
})

// Release the pool so `node --test` can exit.
import { after } from 'node:test'
after(async () => { await pool.end() })
