// Each v2 document contributes on its own sold_at date. Legacy rows already
// represent a mutable sale snapshot, with no separate adjustment date.
export const reportingSales = `(
  SELECT sale.*,
    CASE WHEN sale.status IN ('completed', 'partial_refund')
      AND sale.original_invoice_id IS NULL THEN 1 ELSE 0 END AS report_sale_count,
    CASE WHEN sale.status IN ('completed', 'partial_refund')
      THEN COALESCE(amounts.replacement, sale.final_amount) ELSE 0 END AS report_gross,
    CASE
      WHEN sale.status = 'refunded' AND sale.invoice_id IS NOT NULL
        THEN -sale.return_amount
      WHEN sale.status NOT IN ('completed', 'partial_refund') THEN 0
      WHEN amounts.replacement IS NOT NULL THEN amounts.replacement - amounts.credit
      WHEN sale.invoice_id IS NULL AND sale.status = 'partial_refund'
        THEN sale.final_amount - sale.return_amount
      ELSE sale.final_amount
    END AS report_net,
    CASE
      -- Legacy full returns can have both header amounts cleared by POS sync.
      -- Reconstruct the receipt value only when no refund was recorded.
      WHEN sale.invoice_id IS NULL AND sale.status = 'refunded'
        AND COALESCE(sale.return_amount, 0) = 0
      THEN COALESCE(NULLIF(sale.final_amount, 0), (
        SELECT sum(item.line_total)
        FROM sale_items item
        WHERE item.tenant_id = sale.tenant_id AND item.sale_id = sale.id
          AND item.is_exchange IS NOT TRUE
      ), 0)
      WHEN sale.status = 'refunded' OR
      (sale.invoice_id IS NULL AND sale.status = 'partial_refund')
      THEN sale.return_amount ELSE 0 END AS report_refund,
    COALESCE(amounts.credit, 0) AS report_exchange_credit,
    CASE
      WHEN sale.invoice_id IS NOT NULL AND sale.invoice_type = 'return'
        THEN -COALESCE(NULLIF(sale.tax_amount, 0), credits.tax, 0)
      WHEN sale.status IN ('completed', 'partial_refund') THEN sale.tax_amount - COALESCE(credits.tax, 0)
      ELSE 0
    END AS report_tax,
    CASE
      WHEN sale.invoice_id IS NOT NULL AND sale.invoice_type = 'return'
        THEN -COALESCE(NULLIF(sale.discount_amount, 0), credits.discount, 0)
      WHEN sale.status IN ('completed', 'partial_refund') THEN sale.discount_amount - COALESCE(credits.discount, 0)
      ELSE 0
    END AS report_discount,
    CASE
      WHEN sale.invoice_id IS NOT NULL AND sale.invoice_type = 'return' THEN -sale.return_amount
      WHEN sale.status NOT IN ('completed', 'partial_refund') THEN 0
      WHEN amounts.replacement IS NOT NULL AND COALESCE(
        (sale.invoice_details->>'netDue')::numeric, amounts.replacement - amounts.credit
      ) < 0 THEN COALESCE((sale.invoice_details->>'netDue')::numeric, amounts.replacement - amounts.credit)
      WHEN sale.invoice_id IS NOT NULL THEN sale.paid_amount - COALESCE(
        (sale.invoice_details->>'changeDue')::numeric, sale.return_amount
      )
      WHEN sale.status = 'partial_refund' THEN sale.paid_amount - sale.return_amount
      ELSE sale.paid_amount - LEAST(sale.return_amount, GREATEST(sale.paid_amount - sale.final_amount, 0))
    END AS report_tender
  FROM sales sale
  LEFT JOIN LATERAL (
    SELECT sum(line.line_total) AS credit, sum(line.tax_amount) AS tax,
      sum(line.discount_amount) AS discount
    FROM sale_items line
    WHERE line.tenant_id = sale.tenant_id AND line.sale_id = sale.id AND line.is_returned
  ) credits ON sale.original_invoice_id IS NOT NULL
  LEFT JOIN LATERAL (
    SELECT COALESCE((sale.invoice_details->>'replacementTotal')::numeric, sale.final_amount) AS replacement,
      COALESCE((sale.invoice_details->>'exchangedCredit')::numeric, credits.credit, 0) AS credit
  ) amounts ON sale.original_invoice_id IS NOT NULL AND sale.invoice_type = 'exchange'
)`

export const reportStatuses = "('completed', 'partial_refund', 'refunded')"

// Legacy flags are a snapshot of the sale's remaining lines. For v2, returned
// lines are new negative entries, and exchange replacement lines are positive.
export const reportableLine = `(
  s.invoice_id IS NOT NULL OR (s.status <> 'refunded' AND NOT si.is_returned AND NOT si.is_exchange)
)`
export const reportLineSign = `(CASE WHEN s.invoice_id IS NOT NULL AND si.is_returned THEN -1 ELSE 1 END)`
