import { tenantClientQuery } from '../../../config/db.js'

// A manual price edit (POS Local Admin, IM edit, daily price, approval revert) is the new price
// for every unit on hand. Open FIFO layers must follow, otherwise the next sale drains a layer
// and promoteFrontPrice() writes the OLD price back onto products.selling_price.
export async function syncOpenLayersToPrice(client, tenantId, productId, sellingPrice) {
  if (sellingPrice == null) return
  await tenantClientQuery(
    client,
    tenantId,
    `
      UPDATE product_price_layers
      SET selling_price = $3::numeric
      WHERE tenant_id = $1 AND product_id = $2 AND quantity_remaining > 0
        AND selling_price IS DISTINCT FROM $3::numeric
    `,
    [productId, sellingPrice],
  )
}
