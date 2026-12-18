import { tenantQuery } from '../../../config/db.js'
import { normalizeSearchQuery } from '../../../utils/displayRef.util.js'
import { normalizeImageUrl } from '../../../utils/uploadUrl.util.js'
import { reportingSales } from '../../../utils/salesReporting.sql.js'

const assignedHardwareMatch = `(
  hardware.id::text = employee.hardware_device_id
  OR EXISTS (
    SELECT 1
    FROM hardware_allocations assignment
    WHERE assignment.tenant_id = employee.tenant_id
      AND assignment.branch_id = employee.branch_id
      AND assignment.staff_id = employee.id
      AND assignment.hardware_id = hardware.id
      AND assignment.status = 'active'
  )
)`

const assignedHardwareOrder = `(hardware.type = 'Computers') DESC,
  (hardware.id::text = employee.hardware_device_id) DESC NULLS LAST,
  hardware.id`

const recordedHardwareMatch = `(
  hardware.id::text = LOWER(recorded_device.id)
  OR hardware.display_id = UPPER(recorded_device.id)
  OR hardware.code = recorded_device.id
)`

// UI shows SAL-{saleNumber} / TRK-{saleNumber}; DB stores raw sale_number (e.g. INV-1020)
function normalizeSaleSearchQuery(value) {
  const q = normalizeSearchQuery(value)
  if (!q) return null
  const stripped = q.replace(/^(sal|trk)[-_\s]*/i, '').trim()
  return stripped || q
}

export async function listSales(tenantId, filters = {}) {
  const { includeEmployee = false, includeBranchSaleDetails = false } = filters
  const withEmployee = includeEmployee || includeBranchSaleDetails
  const cashierColumns = withEmployee
    ? `seller.identity ->> 'fullName' AS "cashierName", seller.identity AS "employee"`
    : 'u.full_name AS "cashierName"'
  const cashierJoin = withEmployee
    ? `CROSS JOIN LATERAL (
        SELECT employee_display_identity(s.tenant_id, NULL, s.staff_id) AS identity
      ) current_seller
      CROSS JOIN LATERAL (
        SELECT historical_employee_display(
          s.employee_snapshot, current_seller.identity
        ) ${includeBranchSaleDetails ? `|| CASE
          WHEN current_seller.identity ->> 'employeeId' IS NOT NULL
            THEN jsonb_build_object('employeeId', current_seller.identity ->> 'employeeId')
          ELSE '{}'::jsonb
        END` : ''} AS identity
      ) seller`
    : 'LEFT JOIN users u ON u.id = s.staff_id AND u.tenant_id = s.tenant_id'

  // Export the seller's Staff Management hardware ID, preferring an assigned computer.
  const exportColumns = filters.reference
    ? `(
        SELECT hardware.display_id
        FROM staff employee
        JOIN branch_hardware hardware
          ON hardware.tenant_id = employee.tenant_id
         AND hardware.branch_id = employee.branch_id
        WHERE employee.id = s.staff_id
          AND employee.tenant_id = s.tenant_id
          AND employee.branch_id = s.branch_id
          AND NULLIF(BTRIM(hardware.display_id), '') IS NOT NULL
          AND ${assignedHardwareMatch}
        ORDER BY ${assignedHardwareOrder}
        LIMIT 1
      ) AS "hardwareDisplayId",`
    : ''

  const branchHardwareJoin = includeBranchSaleDetails
    ? `LEFT JOIN pos_sync_events sale_event
        ON sale_event.id = s.pos_event_id
       AND sale_event.tenant_id = s.tenant_id
       AND sale_event.branch_id = s.branch_id
      LEFT JOIN LATERAL (
        SELECT NULLIF(BTRIM(original.device_id), '') AS id
        FROM pos_sync_events original
        WHERE sale_event.event_type = 'refund'
          AND original.tenant_id = s.tenant_id
          AND original.branch_id = s.branch_id
          AND original.event_type = 'sale'
          AND COALESCE(NULLIF(original.payload->>'saleNumber', ''), original.payload->>'invoiceId') = s.sale_number
        ORDER BY original.created_at, original.id
        LIMIT 1
      ) original_device ON true
      CROSS JOIN LATERAL (
        SELECT CASE
          WHEN s.invoice_id IS NOT NULL OR sale_event.event_type = 'sale'
            THEN NULLIF(BTRIM(sale_event.device_id), '')
          ELSE original_device.id
        END AS id
      ) recorded_device
      LEFT JOIN LATERAL (
        SELECT jsonb_build_object(
          'hardwareDisplayId', hardware.display_id,
          'imageUrl', hardware.image_url,
          'name', hardware.name,
          'source', CASE WHEN ${recordedHardwareMatch} THEN 'pos' ELSE 'assignment' END
        ) AS details
        FROM branch_hardware hardware
        LEFT JOIN staff employee
          ON employee.id = s.staff_id
         AND employee.tenant_id = hardware.tenant_id
         AND employee.branch_id = hardware.branch_id
        WHERE hardware.tenant_id = s.tenant_id
          AND hardware.branch_id = s.branch_id
          AND recorded_device.id IS NOT NULL
          AND NULLIF(BTRIM(hardware.display_id), '') IS NOT NULL
          AND (${recordedHardwareMatch} OR ${assignedHardwareMatch})
        ORDER BY CASE
          WHEN hardware.id::text = LOWER(recorded_device.id) THEN 0
          WHEN hardware.display_id = UPPER(recorded_device.id) THEN 1
          WHEN hardware.code = recorded_device.id THEN 2
          ELSE 3
        END, ${assignedHardwareOrder}
        LIMIT 1
      ) sale_hardware ON true`
    : ''

  let query = `
    SELECT 
      s.id,
      s.display_id,
      COALESCE(s.display_id, s.sale_number) AS "saleNumber",
      s.sale_number AS "legacySaleNumber",
      s.invoice_id AS "invoiceId",
      s.original_invoice_id AS "originalInvoiceId",
      s.invoice_type AS "documentKind",
      s.invoice_details AS "invoiceDetails",
      s.report_gross AS "grossSales",
      s.report_net AS "netSales",
      s.report_refund AS "refundAmount",
      s.report_exchange_credit AS "exchangeCredit",
      s.report_tax AS "netTax",
      s.report_tender AS "netTender",
      s.report_sale_count AS "saleCount",
      s.sold_at AS "soldAt",
      s.subtotal,
      s.tax_amount AS "taxAmount",
      s.discount_amount AS "discountAmount",
      s.final_amount AS "finalAmount",
      s.paid_amount AS "paidAmount",
      s.return_amount AS "returnAmount",
      s.status,
      ${cashierColumns},
      ${exportColumns}
      ${includeBranchSaleDetails ? 'sale_hardware.details AS hardware,' : ''}
      COALESCE(s.currency, 'PKR') AS currency,
      line_data.items
    FROM ${reportingSales} s
    ${cashierJoin}
    ${branchHardwareJoin}
    CROSS JOIN LATERAL (
      SELECT
      COALESCE(
        json_agg(
          json_build_object(
            'id', si.id,
            'name', COALESCE(si.invoice_item_details->>'name', parent.name, p.name),
            'variantLabel', NULLIF(trim(p.variant_label), ''),
            'quantity', si.quantity,
            'unitPrice', si.unit_price,
            'lineTotal', si.line_total,
            'discountAmount', si.discount_amount,
            'taxAmount', si.tax_amount,
            'isReturned', si.is_returned,
            'isExchange', si.is_exchange,
            'originalItemId', si.original_item_id,
            'priceDispute', (
              SELECT pc.status FROM pos_price_changes pc
              WHERE NOT si.is_returned AND pc.tenant_id = s.tenant_id AND pc.branch_id = s.branch_id
                AND pc.product_id = si.product_id AND pc.new_price = si.unit_price
                AND s.sold_at >= pc.changed_at
                AND (pc.resolved_at IS NULL OR s.sold_at < pc.resolved_at)
              ORDER BY pc.changed_at DESC LIMIT 1
            )
          ) ORDER BY si.created_at, si.id
        ),
        '[]'
      ) AS items
      FROM sale_items si
      LEFT JOIN products p ON p.id = si.product_id AND p.tenant_id = si.tenant_id
      LEFT JOIN products parent ON parent.id = p.parent_id AND parent.tenant_id = p.tenant_id
      WHERE si.sale_id = s.id AND si.tenant_id = s.tenant_id
    ) line_data
    WHERE s.tenant_id = $1
  `
  const params = []
  if (filters.branchId) {
    params.push(filters.branchId)
    query += ` AND s.branch_id = $${params.length + 1}`
  }
  if (filters.reference) {
    params.push(filters.reference)
    const idx = params.length + 1
    query += /^[A-Z0-9]{8}$/i.test(filters.reference)
      ? ` AND s.invoice_id = UPPER($${idx})`
      : ` AND s.id = $${idx}::uuid`
  }
  if (filters.familyInvoiceIds) {
    params.push(filters.familyInvoiceIds)
    const idx = params.length + 1
    query += ` AND (s.original_invoice_id = ANY($${idx}::text[])
      OR (s.original_invoice_id IS NULL AND s.invoice_id = ANY($${idx}::text[])))`
  }

  // Match raw sale_number, UUID, or UI-prefixed SAL-/TRK- queries
  const saleQ = normalizeSaleSearchQuery(filters.q)
  if (saleQ) {
    params.push(saleQ, normalizeSearchQuery(filters.q))
    const [idx, rawIdx] = [params.length, params.length + 1]
    query += ` AND (
      strpos(lower(s.invoice_id), lower($${rawIdx})) > 0
      OR strpos(lower(s.display_id), lower($${rawIdx})) > 0
      OR strpos(lower(s.legacy_id), lower($${rawIdx})) > 0
      OR strpos(lower(s.sale_number), lower($${rawIdx})) > 0
      OR strpos(lower(s.sale_number), lower($${idx})) > 0
      OR strpos(s.id::text, lower($${rawIdx})) > 0
    `
    if (includeEmployee) {
      query += `
        OR strpos(lower(seller.identity ->> 'fullName'), lower($${rawIdx})) > 0
        OR strpos(lower(seller.identity ->> 'employeeId'), lower($${rawIdx})) > 0
      `
    }
    query += ')'
  }

  // Date range: from/to inclusive. Legacy `date` = single day (from=to).
  const rangeFrom = filters.from || filters.date || null
  const rangeTo = filters.to || filters.date || null
  if (rangeFrom) {
    params.push(rangeFrom)
    query += ` AND s.sold_at::date >= $${params.length + 1}::date`
  }
  if (rangeTo) {
    params.push(rangeTo)
    query += ` AND s.sold_at::date <= $${params.length + 1}::date`
  }

  // Catalog cascade: category → subcategory → product → variant (variant wins if set)
  if (filters.variantId) {
    params.push(filters.variantId)
    query += ` AND EXISTS (
      SELECT 1 FROM sale_items si_v
      WHERE si_v.sale_id = s.id
        AND si_v.tenant_id = s.tenant_id
        AND si_v.product_id = $${params.length + 1}
    )`
  } else if (filters.productId) {
    params.push(filters.productId)
    query += ` AND EXISTS (
      SELECT 1 FROM sale_items si_p
      JOIN products p_p ON p_p.id = si_p.product_id AND p_p.tenant_id = si_p.tenant_id
      WHERE si_p.sale_id = s.id
        AND si_p.tenant_id = s.tenant_id
        AND (
          si_p.product_id = $${params.length + 1}
          OR p_p.parent_id = $${params.length + 1}
        )
    )`
  } else if (filters.subcategoryId) {
    params.push(filters.subcategoryId)
    query += ` AND EXISTS (
      SELECT 1 FROM sale_items si_s
      JOIN products p_s ON p_s.id = si_s.product_id AND p_s.tenant_id = si_s.tenant_id
      WHERE si_s.sale_id = s.id
        AND si_s.tenant_id = s.tenant_id
        AND p_s.subcategory_id = $${params.length + 1}
    )`
  } else if (filters.categoryId || filters.category_id) {
    const catId = filters.categoryId || filters.category_id
    params.push(catId)
    query += ` AND EXISTS (
      SELECT 1 FROM sale_items si2
      JOIN products p2 ON p2.id = si2.product_id AND p2.tenant_id = si2.tenant_id
      WHERE si2.sale_id = s.id
        AND si2.tenant_id = s.tenant_id
        AND (
          p2.category_id = $${params.length + 1}
          OR p2.subcategory_id = $${params.length + 1}
        )
    )`
  }

  query += ' ORDER BY s.sold_at DESC, s.invoice_history_order DESC NULLS LAST, s.id DESC'

  const { rows } = await tenantQuery(tenantId, query, params)
  // Sale-level tag: pending | approved | rejected | superseded when any line sold at a disputed POS price
  return rows.map((r) => ({
    ...r,
    ...(includeBranchSaleDetails && {
      employee: r.employee && { ...r.employee, imageUrl: normalizeImageUrl(r.employee.imageUrl) },
      hardware: r.hardware && { ...r.hardware, imageUrl: normalizeImageUrl(r.hardware.imageUrl) },
    }),
    priceDispute: (r.items || []).map((i) => i.priceDispute).find(Boolean) || null,
  }))
}

const familyKey = (sale) => sale.originalInvoiceId || sale.invoiceId || sale.id

function groupByFamily(documents) {
  const families = new Map()
  for (const doc of documents) {
    const key = familyKey(doc)
    if (!families.has(key)) families.set(key, [])
    families.get(key).push(doc)
  }
  return families
}

export async function listSaleFamilies(tenantId, filters) {
  const matches = await listSales(tenantId, filters)
  const families = groupByFamily(matches)
  const exactQuery = filters.q?.trim().toUpperCase()
  const needsHistory = ['q', 'date', 'from', 'to', 'categoryId', 'subcategoryId', 'productId', 'variantId']
    .some((key) => filters[key])
  const familyInvoiceIds = [...families.entries()]
    .filter(([, documents]) => documents[0].invoiceId)
    .map(([key]) => key)
  const history = needsHistory && familyInvoiceIds.length
    ? groupByFamily(await listSales(tenantId, {
        branchId: filters.branchId,
        includeEmployee: filters.includeEmployee,
        includeBranchSaleDetails: filters.includeBranchSaleDetails,
        familyInvoiceIds,
      }))
    : families
  const items = [...families.entries()].map(([key, documents]) => {
    const family = history.get(key) || documents
    const exactMatch = documents.find((doc) => doc.invoiceId && doc.invoiceId === exactQuery)
    const documentRefs = family.map(({ id, invoiceId, originalInvoiceId, documentKind, soldAt }) => ({
      id, invoiceId, originalInvoiceId, documentKind, soldAt,
    }))
    return { ...family[0], documentRefs, matchedInvoiceId: exactMatch?.invoiceId ?? null }
  }).sort((left, right) => new Date(right.soldAt) - new Date(left.soldAt))

  const kpis = matches.reduce((totals, sale) => {
    totals.totalSales += Number(sale.netSales)
    totals.grossSales += Number(sale.grossSales)
    totals.totalRefunds += Number(sale.status === 'refunded')
    totals.refundAmount += Number(sale.refundAmount)
    totals.exchangeCredit += Number(sale.exchangeCredit)
    totals.totalTax += Number(sale.netTax)
    totals.netTender += Number(sale.netTender)
    totals.transactionCount += Number(sale.saleCount)
    return totals
  }, { totalSales: 0, grossSales: 0, totalRefunds: 0, refundAmount: 0, exchangeCredit: 0, totalTax: 0, netTender: 0, transactionCount: 0 })
  return { items, kpis: Object.fromEntries(Object.entries(kpis).map(([key, value]) => [key, Number(value.toFixed(2))])) }
}

export async function getSaleFamily(tenantId, reference, scope) {
  const [document] = await listSales(tenantId, { ...scope, reference })
  if (!document) return null
  const history = document.invoiceId
    ? await listSales(tenantId, { ...scope, familyInvoiceIds: [familyKey(document)] })
    : [document]
  return { document, history }
}

export async function isInvoiceDocument(tenantId, reference, branchId) {
  const key = /^[A-Z0-9]{8}$/i.test(reference) ? 'invoice_id = UPPER($2)' : 'id = $2::uuid'
  const { rows } = await tenantQuery(tenantId, `
    SELECT 1 FROM sales WHERE tenant_id = $1 AND ${key} AND invoice_id IS NOT NULL
      AND ($3::uuid IS NULL OR branch_id = $3)
  `, [reference, branchId])
  return rows.length > 0
}

export async function refundSale(tenantId, saleId, { branchId = null } = {}) {
  const { rows } = await tenantQuery(
    tenantId,
    `
      UPDATE sales
      SET status = 'refunded', return_amount = final_amount
      WHERE tenant_id = $1 AND id = $2 AND status != 'refunded'
        AND invoice_id IS NULL
        AND ($3::uuid IS NULL OR branch_id = $3)
      RETURNING id, status, final_amount AS "refundedAmount"
    `,
    [saleId, branchId],
  )
  return rows[0]
}
