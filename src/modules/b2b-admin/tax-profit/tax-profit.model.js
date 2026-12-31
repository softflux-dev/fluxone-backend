import { productPurchaseSql } from '../../inventory-manager/products/product.shared.js'
import { reportStatuses, reportableLine, reportLineSign } from '../../../utils/salesReporting.sql.js'
import { tenantClientQuery, tenantQuery, withTransaction } from '../../../config/db.js'
import {
  actualMarginAmount,
  actualMarginPercent,
} from '../../../utils/pricing.util.js'
import { priceBreakdown } from '../../../utils/priceMath.js'
import { findOrCreateTaxByRate } from '../../../utils/tax.util.js'
import { broadcastSyncRequired } from '../../sync/syncHub.js'
import { normalizeImageUrl } from '../../../utils/uploadUrl.util.js'

// as per company code policy — Final matches IM/POS: selling − discount + tax
function mapProductRow(row) {
  if (!row) return null
  const baseCost = Number(row.baseCost) || 0
  const sellingPrice = Number(row.sellingPrice) || 0
  const discountPercent = Number(row.discountPercent) || 0
  const profitPct = Number(row.profitPct) || 0
  const taxPct = Number(row.taxPct) || 0
  const { discounted, taxAmount, final: finalPrice, rounding } = priceBreakdown(
    sellingPrice,
    discountPercent,
    taxPct,
  )
  const marginAmount = actualMarginAmount(baseCost, discounted)
  const marginPercent = actualMarginPercent(baseCost, discounted)
  const unitsSold = Number(row.unitsSold) || 0
  const totalTax = Number(row.totalTax) || 0
  const totalRevenue = Number(row.totalRevenue) || 0

  return {
    id: row.id,
    display_id: row.display_id,
    itemCode: row.itemCode || '',
    name: row.name || '',
    image: normalizeImageUrl(row.imageUrl) || row.imageUrl || '',
    barcode: row.barcode || '',
    categoryId: row.categoryId || null,
    category: row.categoryName || '',
    subcategoryId: row.subcategoryId || null,
    subcategory: row.subcategoryName || '',
    scale: row.scale || '',
    scaleLabel: row.scale || '',
    parentId: row.parentId || null,
    variantLabel: row.variantLabel || '',
    type: row.type || 'single',
    branchId: row.branchId || null,
    branchName: row.branchName || '',
    baseCost,
    sellingPrice,
    discountPercent,
    profitPct,
    taxPct,
    marginAmount,
    marginPercent,
    discountedPrice: discounted,
    taxAmount,
    roundingAdjustment: rounding,
    profitAmount: marginAmount,
    profitPercent: marginPercent,
    unitsSold,
    totalRevenue,
    totalTax,
    totalProfit: Math.round((totalRevenue - totalTax - unitsSold * baseCost) * 100) / 100,
    finalPrice,
    status: row.status || 'open',
  }
}

function sortClause(sort) {
  switch (sort) {
    case 'top_sales':
    case 'all':
      return 'COALESCE(sales.units, 0) DESC, p.name ASC'
    case 'top_profit':
      return `(ROUND(p.selling_price * (1 - COALESCE(p.discount_percent, o.percent, 0) / 100.0), 2)
        - ${productPurchaseSql}) / NULLIF(${productPurchaseSql}, 0) DESC NULLS LAST, p.name ASC`
    case 'slow_moving':
      return 'COALESCE(sales.units, 0) ASC, p.name ASC'
    default:
      return 'COALESCE(sales.units, 0) DESC, p.name ASC'
  }
}

export async function listTaxProfitProducts(tenantId, filters = {}) {
  const page = Math.max(1, Number(filters.page) || 1)
  const limit = Math.min(200, Math.max(1, Number(filters.limit) || 8))
  const offset = (page - 1) * limit
  const q = filters.q?.trim() || null
  const branchId = filters.branchId || null
  const categoryId = filters.categoryId || null
  const subcategoryId = filters.subcategoryId || null
  // Product / variant filters (TC-054) — replace legacy scale filter
  const productId = filters.productId || null
  const variantId = filters.variantId || null
  const sort = filters.sort || 'all'
  // Optional sales date range (YYYY-MM-DD, inclusive); both empty = all time
  const from = filters.from || null
  const to = filters.to || null

  const { rows } = await tenantQuery(
    tenantId,
    `
      SELECT
        p.id,
        p.item_code AS "itemCode",
        p.display_id AS "display_id",
        p.name,
        -- Variant children often have empty image_url; fall back to parent (shared product image)
        COALESCE(
          NULLIF(trim(p.image_url), ''),
          NULLIF(trim(parent.image_url), '')
        ) AS "imageUrl",
        p.barcode,
        p.scale,
        p.status,
        p.type,
        p.parent_id AS "parentId",
        p.variant_label AS "variantLabel",
        p.branch_id AS "branchId",
        b.name AS "branchName",
        p.category_id AS "categoryId",
        c.name AS "categoryName",
        p.subcategory_id AS "subcategoryId",
        sc.name AS "subcategoryName",
        ${productPurchaseSql} AS "baseCost",
        p.selling_price AS "sellingPrice",
        COALESCE(p.discount_percent, o.percent, 0) AS "discountPercent",
        COALESCE(p.profit_percent, 0) AS "profitPct",
        COALESCE(tax.tax_percent, 0) AS "taxPct",
        COALESCE(sales.units, 0) AS "unitsSold",
        COALESCE(sales.revenue, 0) AS "totalRevenue",
        COALESCE(sales.tax, 0) AS "totalTax",
        count(*) OVER()::int AS "_total"
      FROM products p
      LEFT JOIN products parent
        ON parent.id = p.parent_id AND parent.tenant_id = p.tenant_id
      LEFT JOIN branches b ON b.id = p.branch_id AND b.tenant_id = p.tenant_id
      LEFT JOIN categories c ON c.id = p.category_id AND c.tenant_id = p.tenant_id
      LEFT JOIN categories sc ON sc.id = p.subcategory_id AND sc.tenant_id = p.tenant_id
      LEFT JOIN offers o ON o.id = p.offer_id AND o.tenant_id = p.tenant_id
      LEFT JOIN LATERAL (
        SELECT COALESCE(sum(t.rate_percent), 0) AS tax_percent
        FROM product_taxes pt
        JOIN taxes t ON t.id = pt.tax_id AND t.tenant_id = p.tenant_id
        WHERE pt.tenant_id = p.tenant_id AND pt.product_id = p.id
      ) tax ON true
      LEFT JOIN LATERAL (
        SELECT COALESCE(sum(${reportLineSign} * si.quantity), 0)::numeric AS units,
               COALESCE(sum(${reportLineSign} * si.line_total), 0)::numeric AS revenue,
               COALESCE(sum(${reportLineSign} * si.tax_amount), 0)::numeric AS tax
        FROM sale_items si
        JOIN sales s ON s.id = si.sale_id AND s.tenant_id = si.tenant_id
        WHERE si.tenant_id = p.tenant_id
          AND si.product_id = p.id
          AND s.status IN ${reportStatuses}
          AND ${reportableLine}
          AND ($9::date IS NULL OR s.sold_at >= $9::date)
          AND ($10::date IS NULL OR s.sold_at < ($10::date + 1))
      ) sales ON true
      WHERE p.tenant_id = $1
        AND p.status = 'active'
        -- Hide empty variant parent shells from pricing table (children are priced)
        AND NOT (p.type = 'variant' AND p.parent_id IS NULL)
        AND (
          $2::text IS NULL
          OR p.name ILIKE '%' || $2 || '%'
          OR p.item_code ILIKE '%' || $2 || '%'
          OR p.display_id ILIKE '%' || $2 || '%'
          OR p.legacy_id ILIKE '%' || $2 || '%'
          OR p.barcode ILIKE '%' || $2 || '%'
          OR COALESCE(p.variant_label, '') ILIKE '%' || $2 || '%'
          OR p.id::text ILIKE '%' || $2 || '%'
        )
        AND ($3::uuid IS NULL OR p.branch_id = $3)
        AND ($4::uuid IS NULL OR p.category_id = $4)
        AND ($5::uuid IS NULL OR p.subcategory_id = $5)
        AND (
          $6::uuid IS NULL
          OR p.id = $6
          OR p.parent_id = $6
        )
        AND ($7::uuid IS NULL OR p.id = $7)
      ORDER BY ${sortClause(sort)}
      LIMIT $8 OFFSET $11
    `,
    [q, branchId, categoryId, subcategoryId, productId, variantId, limit, from, to, offset],
  )

  const total = rows[0]?._total || 0
  const items = rows.map(({ _total, ...row }) => mapProductRow(row))
  return { items, total, page, limit }
}

export async function getTaxProfitMeta(tenantId) {
  const [
    { rows: categoryRows },
    { rows: productRows },
    { rows: taxRows },
    { rows: tenantRows },
    { rows: branchRows },
  ] =
    await Promise.all([
      tenantQuery(
        tenantId,
        `
          SELECT
            id,
            name,
            parent_id AS "parentId",
            branch_id AS "branchId"
          FROM categories
          WHERE tenant_id = $1
            AND COALESCE(is_active, true) = true
          ORDER BY name ASC
        `,
      ),
      // Top-level products for Product filter (+ nested variants when type=variant)
      tenantQuery(
        tenantId,
        `
          SELECT
            p.id,
            p.name,
            p.type,
            p.branch_id AS "branchId",
            p.category_id AS "categoryId",
            p.subcategory_id AS "subcategoryId",
            COALESCE(
              (
                SELECT json_agg(
                  json_build_object(
                    'id', c.id,
                    'label', COALESCE(NULLIF(trim(c.variant_label), ''), c.name)
                  )
                  ORDER BY c.variant_label ASC NULLS LAST, c.name ASC
                )
                FROM products c
                WHERE c.tenant_id = p.tenant_id
                  AND c.parent_id = p.id
                  AND c.status = 'active'
              ),
              '[]'::json
            ) AS variants
          FROM products p
          WHERE p.tenant_id = $1 AND p.status = 'active'
            AND p.parent_id IS NULL
          ORDER BY p.name ASC
        `,
      ),
      tenantQuery(
        tenantId,
        `
          SELECT
            id,
            name,
            rate_percent AS "ratePercent"
          FROM taxes
          WHERE tenant_id = $1
          ORDER BY rate_percent ASC, name ASC
        `,
      ),
      tenantQuery(
        tenantId,
        `
          SELECT
            COALESCE(default_profit_percent, 0) AS "defaultProfitPercent",
            COALESCE(default_tax_percent, 0) AS "defaultTaxPercent"
          FROM tenants
          WHERE id = $1
          LIMIT 1
        `,
      ),
      tenantQuery(
        tenantId,
        `
          SELECT id, name
          FROM branches
          WHERE tenant_id = $1
          ORDER BY name ASC
        `,
      ),
    ])

  const parents = categoryRows.filter((c) => !c.parentId)
  const childrenByParent = new Map()
  for (const row of categoryRows) {
    if (!row.parentId) continue
    const list = childrenByParent.get(row.parentId) || []
    list.push({ id: row.id, name: row.name, branchId: row.branchId || null })
    childrenByParent.set(row.parentId, list)
  }

  const tenantDef = tenantRows[0] || {}

  return {
    branches: branchRows.map((b) => ({
      id: b.id,
      name: b.name,
    })),
    categories: parents.map((p) => ({
      id: p.id,
      name: p.name,
      branchId: p.branchId || null,
      children: childrenByParent.get(p.id) || [],
    })),
    // Product filter options (TC-054); scales removed
    products: productRows.map((p) => ({
      id: p.id,
      name: p.name,
      type: p.type,
      branchId: p.branchId || null,
      categoryId: p.categoryId || null,
      subcategoryId: p.subcategoryId || null,
      variants: Array.isArray(p.variants) ? p.variants : [],
    })),
    scales: [],
    taxes: taxRows.map((t) => ({
      id: t.id,
      name: t.name,
      ratePercent: Number(t.ratePercent) || 0,
    })),
    defaults: {
      defaultProfitPercent: Number(tenantDef.defaultProfitPercent) || 0,
      defaultTaxPercent: Number(tenantDef.defaultTaxPercent) || 0,
    },
  }
}

// Tenant defaults only — never mutates existing products (use bulk-profit / bulk-tax for that).
export async function updateTaxProfitDefaults(tenantId, { defaultProfitPercent, defaultTaxPercent }) {
  return withTransaction(async (client) => {
    const setClauses = []
    const params = []

    if (defaultProfitPercent !== undefined) {
      params.push(Number(defaultProfitPercent))
      setClauses.push(`default_profit_percent = $${params.length + 1}::numeric`)
    }
    if (defaultTaxPercent !== undefined) {
      params.push(Number(defaultTaxPercent))
      setClauses.push(`default_tax_percent = $${params.length + 1}::numeric`)
    }

    if (setClauses.length > 0) {
      await tenantClientQuery(
        client,
        tenantId,
        `
          UPDATE tenants
          SET ${setClauses.join(', ')}
          WHERE id = $1
        `,
        params,
      )
    }

    const { rows: updatedTenant } = await tenantClientQuery(
      client,
      tenantId,
      `
        SELECT
          COALESCE(default_profit_percent, 0) AS "defaultProfitPercent",
          COALESCE(default_tax_percent, 0) AS "defaultTaxPercent"
        FROM tenants
        WHERE id = $1
      `,
    )

    const row = updatedTenant[0] || {}
    return {
      defaultProfitPercent: Number(row.defaultProfitPercent) || 0,
      defaultTaxPercent: Number(row.defaultTaxPercent) || 0,
      appliedToAll: false,
      updatedCount: 0,
    }
  })
}

async function assertProductsBelongToTenant(client, tenantId, productIds) {
  const { rows } = await tenantClientQuery(
    client,
    tenantId,
    `
      SELECT id, type
      FROM products
      WHERE tenant_id = $1
        AND id = ANY($2::uuid[])
    `,
    [productIds],
  )
  if (rows.length !== productIds.length) {
    const error = new Error('One or more products were not found in this company')
    error.status = 404
    throw error
  }
  return rows
}

export async function bulkSetProfitPercent(tenantId, productIds, profitPercent) {
  const uniqueIds = [...new Set(productIds)]
  const rate = Number(profitPercent)

  return withTransaction(async (client) => {
    await assertProductsBelongToTenant(client, tenantId, uniqueIds)

    const { rowCount } = await tenantClientQuery(
      client,
      tenantId,
      `
        UPDATE products AS p
        SET
          profit_percent = $2::numeric,
          selling_price = ROUND((${productPurchaseSql}) * (1 + ($2::numeric / 100)), 2),
          updated_at = now()
        WHERE tenant_id = $1
          AND id = ANY($3::uuid[])
      `,
      [rate, uniqueIds],
    )

    return { updated: rowCount || 0, profitPercent: rate }
  })
}

export async function bulkSetTaxPercent(tenantId, productIds, taxPercent) {
  const uniqueIds = [...new Set(productIds)]
  const rate = Number(taxPercent)

  return withTransaction(async (client) => {
    const products = await assertProductsBelongToTenant(client, tenantId, uniqueIds)
    if (rate > 0 && products.some((product) => product.type === 'bundle')) {
      const error = new Error('Tax cannot be applied to bundles. Deselect bundles and try again.')
      error.status = 422
      throw error
    }

    // Clear existing tax links for selected products
    await tenantClientQuery(
      client,
      tenantId,
      `
        DELETE FROM product_taxes
        WHERE tenant_id = $1
          AND product_id = ANY($2::uuid[])
      `,
      [uniqueIds],
    )

    // Tax change = price change for POS: bump updated_at so delta sync re-pulls these products
    await tenantClientQuery(
      client,
      tenantId,
      `UPDATE products SET updated_at = now() WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
      [uniqueIds],
    )
    ;(client.afterCommit ||= []).push(() => broadcastSyncRequired(tenantId, null, 'price'))

    // 0% = tax-exempt (no product_taxes rows)
    if (rate === 0) {
      return { updated: uniqueIds.length, taxPercent: rate }
    }

    const taxId = await findOrCreateTaxByRate(tenantId, rate, client)

    await tenantClientQuery(
      client,
      tenantId,
      `
        INSERT INTO product_taxes (tenant_id, product_id, tax_id)
        SELECT $1, x.product_id, $2::uuid
        FROM unnest($3::uuid[]) AS x(product_id)
        ON CONFLICT DO NOTHING
      `,
      [taxId, uniqueIds],
    )

    return { updated: uniqueIds.length, taxPercent: rate }
  })
}
