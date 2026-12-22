// PostgreSQL evaluates all SET expressions against the same pre-edit row.
export function purchasePriceUpdate(paramIndex) {
  const price = `$${paramIndex}::numeric(12,2)`
  const changed = `${price} IS NOT NULL AND purchase_price IS DISTINCT FROM ${price}`
  return `
    last_purchase_price = CASE WHEN ${changed}
      THEN purchase_price ELSE last_purchase_price END,
    last_purchase_supplier_id = CASE WHEN ${changed}
      THEN current_purchase_supplier_id ELSE last_purchase_supplier_id END,
    purchase_price = COALESCE(${price}, purchase_price)`
}
