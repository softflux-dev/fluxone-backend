import { tenantClientQuery } from '../../../config/db.js'
import { supersedePendingPriceChanges } from '../pricing-approvals/pricing.model.js'
import { broadcastSyncRequired } from '../../sync/syncHub.js'

// True = keep the old sell price until that quantity is gone (BM toggle OFF).
export async function shouldKeepExistingStockPrice(client, tenantId) {
  const { rows } = await tenantClientQuery(
    client,
    tenantId,
    `SELECT price_requires_stock_utilized AS enabled FROM tenants WHERE id = $1 LIMIT 1`,
    [],
  )
  return rows[0]?.enabled !== false
}

async function loadProduct(client, tenantId, productId) {
  const { rows } = await tenantClientQuery(
    client,
    tenantId,
    `
      SELECT
        quantity,
        branch_id AS "branchId",
        selling_price AS "sellingPrice",
        purchase_price AS "purchasePrice"
      FROM products
      WHERE tenant_id = $1 AND id = $2
      FOR UPDATE
    `,
    [productId],
  )
  return rows[0] || null
}

async function layeredQty(client, tenantId, productId) {
  const { rows } = await tenantClientQuery(
    client,
    tenantId,
    `
      SELECT COALESCE(sum(quantity_remaining), 0)::numeric AS qty
      FROM product_price_layers
      WHERE tenant_id = $1 AND product_id = $2
    `,
    [productId],
  )
  return Number(rows[0]?.qty) || 0
}

async function insertLayer(client, tenantId, productId, qty, sellingPrice, purchasePrice, sourceLedgerId = null) {
  const amount = Number(qty)
  if (!(amount > 0)) return
  await tenantClientQuery(
    client,
    tenantId,
    `
      INSERT INTO product_price_layers (
        tenant_id, product_id, quantity_remaining, selling_price, purchase_price, source_ledger_id
      )
      VALUES ($1, $2, $3, $4, $5, $6)
    `,
    [productId, amount, sellingPrice ?? 0, purchasePrice ?? null, sourceLedgerId],
  )
}

// Each stock-in gets its own batch (no merging), so every batch maps to exactly one ledger row.
async function appendLayer(client, tenantId, productId, qty, sellingPrice, purchasePrice, sourceLedgerId = null) {
  const sell = Number(sellingPrice) || 0
  await insertLayer(client, tenantId, productId, qty, sell, purchasePrice, sourceLedgerId)
}

async function rewriteOpenLayers(client, tenantId, productId, sellingPrice, purchasePrice) {
  await tenantClientQuery(
    client,
    tenantId,
    `
      UPDATE product_price_layers
      SET selling_price = COALESCE($3::numeric, selling_price)
      WHERE tenant_id = $1 AND product_id = $2 AND quantity_remaining > 0
    `,
    [productId, sellingPrice ?? null],
  )
  await tenantClientQuery(
    client,
    tenantId,
    `
      UPDATE products
      SET
        selling_price = COALESCE($3::numeric, selling_price),
        purchase_price = COALESCE($4::numeric, purchase_price),
        updated_at = now()
      WHERE tenant_id = $1 AND id = $2
    `,
    [productId, sellingPrice ?? null, purchasePrice ?? null],
  )
}

async function promoteFrontPrice(client, tenantId, productId) {
  const { rows } = await tenantClientQuery(
    client,
    tenantId,
    `
      SELECT selling_price AS "sellingPrice", purchase_price AS "purchasePrice"
      FROM product_price_layers
      WHERE tenant_id = $1 AND product_id = $2 AND quantity_remaining > 0
      ORDER BY created_at ASC, id ASC
      LIMIT 1
    `,
    [productId],
  )
  if (!rows[0]) return
  await tenantClientQuery(
    client,
    tenantId,
    `
      UPDATE products
      SET
        selling_price = $3,
        purchase_price = COALESCE($4::numeric, purchase_price),
        updated_at = now()
      WHERE tenant_id = $1 AND id = $2
        AND (selling_price IS DISTINCT FROM $3::numeric
          OR purchase_price IS DISTINCT FROM COALESCE($4::numeric, purchase_price))
    `,
    [productId, rows[0].sellingPrice, rows[0].purchasePrice],
  )
}

// Takes units from batches and returns the cost of what was taken.
// preferLedgerId: take from the batch created by that stock-in first (reversals), then FIFO.
async function consumeLayers(client, tenantId, productId, qty, { preferLedgerId = null, fallbackCost = 0 } = {}) {
  let left = Number(qty)
  let cost = 0
  if (!(left > 0)) return { taken: 0, cost: 0 }
  const { rows } = await tenantClientQuery(
    client,
    tenantId,
    `
      SELECT id, quantity_remaining AS "quantityRemaining", purchase_price AS "purchasePrice",
             source_ledger_id AS "sourceLedgerId"
      FROM product_price_layers
      WHERE tenant_id = $1 AND product_id = $2 AND quantity_remaining > 0
      ORDER BY (source_ledger_id IS NOT DISTINCT FROM $3::uuid AND $3::uuid IS NOT NULL) DESC,
               created_at ASC, id ASC
      FOR UPDATE
    `,
    [productId, preferLedgerId],
  )
  const taken = Math.min(Number(qty), rows.reduce((s, l) => s + Number(l.quantityRemaining), 0))
  for (const layer of rows) {
    if (left <= 0) break
    const have = Number(layer.quantityRemaining) || 0
    const take = Math.min(have, left)
    await tenantClientQuery(
      client,
      tenantId,
      `
        UPDATE product_price_layers
        SET quantity_remaining = quantity_remaining - $3
        WHERE tenant_id = $1 AND id = $2
      `,
      [layer.id, take],
    )
    const unitCost = layer.purchasePrice == null ? Number(fallbackCost) || 0 : Number(layer.purchasePrice)
    cost += take * unitCost
    left -= take
  }
  await promoteFrontPrice(client, tenantId, productId)
  return { taken, cost: Math.round(cost * 100) / 100 }
}

// Cover stock that existed before layers were tracked, at the current product price.
async function seedUnlayered(client, tenantId, productId, product, uncovered) {
  const gap = Number(uncovered)
  if (!(gap > 0)) return
  await insertLayer(
    client,
    tenantId,
    productId,
    gap,
    product.sellingPrice ?? 0,
    product.purchasePrice ?? null,
  )
}

// Stock-in moved the live selling price: pending POS prices lose (IM is newer) and POS gets a sync signal.
async function announcePriceChange(client, tenantId, productId, branchId, oldPrice) {
  const { rows } = await tenantClientQuery(
    client,
    tenantId,
    `SELECT selling_price AS "sellingPrice" FROM products WHERE tenant_id = $1 AND id = $2`,
    [productId],
  )
  const next = rows[0]?.sellingPrice
  if (next == null || Number(next) === Number(oldPrice)) return
  await supersedePendingPriceChanges(client, tenantId, { productId, branchId, newPrice: next })
  ;(client.afterCommit ||= []).push(() => broadcastSyncRequired(tenantId, branchId || null, 'price'))
}

// delta > 0 adds a lot (tagged with sourceLedgerId). delta < 0 sells or removes units:
// oldest first, or from preferLedgerId's batch first. Returns { unitCost } for removals.
export async function applyPriceLayersForMovement(
  client,
  tenantId,
  { productId, delta, sellingPrice = null, purchasePrice = null, sourceLedgerId = null, preferLedgerId = null },
) {
  const change = Number(delta) || 0
  if (!change || !productId) return null

  const product = await loadProduct(client, tenantId, productId)
  if (!product) return null

  const onHand = Number(product.quantity) || 0
  const layered = await layeredQty(client, tenantId, productId)
  const keepOld = await shouldKeepExistingStockPrice(client, tenantId)
  const nextSell = sellingPrice != null ? Number(sellingPrice) : Number(product.sellingPrice) || 0
  const nextBuy = purchasePrice != null ? Number(purchasePrice) : product.purchasePrice

  if (change > 0) {
    const previous = onHand - change
    await seedUnlayered(client, tenantId, productId, product, previous - layered)

    if (!keepOld && (sellingPrice != null || purchasePrice != null)) {
      await rewriteOpenLayers(client, tenantId, productId, sellingPrice, purchasePrice)
    }

    await appendLayer(client, tenantId, productId, change, nextSell, nextBuy, sourceLedgerId)

    if (!keepOld && (sellingPrice != null || purchasePrice != null)) {
      await rewriteOpenLayers(client, tenantId, productId, sellingPrice, purchasePrice)
    } else if (previous <= 0) {
      await promoteFrontPrice(client, tenantId, productId)
    }
    await announcePriceChange(client, tenantId, productId, product.branchId, product.sellingPrice)
    return null
  }

  const removed = Math.abs(change)
  const before = onHand + removed
  await seedUnlayered(client, tenantId, productId, product, before - layered)
  const { taken, cost } = await consumeLayers(client, tenantId, productId, removed, {
    preferLedgerId,
    fallbackCost: product.purchasePrice,
  })
  return { unitCost: taken > 0 ? Math.round((cost / taken) * 100) / 100 : null }
}
