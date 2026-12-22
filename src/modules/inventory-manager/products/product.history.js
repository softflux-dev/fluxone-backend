import { tenantQuery } from '../../../config/db.js'
import { branchClause } from './product.shared.js'

const PAGE_SIZE = 20

export async function readProductHistory(tenantId, id, branchId, { cursor, order }) {
  const oldest = order === 'oldest'
  // Compare each SKU against its own last state, even at a page boundary.
  const { rows } = await tenantQuery(tenantId, `
    WITH initial_variants AS (
      SELECT parent.id AS parent_event, child.id AS child_event
      FROM product_history parent
      JOIN product_history child ON child.tenant_id = parent.tenant_id
        AND child.catalog_id = parent.product_id AND child.product_id <> parent.product_id
        AND child.branch_id IS NOT DISTINCT FROM parent.branch_id
        AND child.event = parent.event
      WHERE parent.tenant_id = $1 AND parent.product_id = $2
        ${branchClause('parent', 3)}
        AND parent.snapshot->>'type' = 'variant'
        AND (parent.event = 'baseline' OR (parent.event = 'created'
          AND parent.snapshot->>'created_at' = child.snapshot->>'created_at'))
    )
    SELECT h.id::text AS "eventId", h.recorded_at AS "recordedAt", h.event, h.snapshot,
      (SELECT jsonb_agg(v.snapshot ORDER BY v.snapshot->>'variant_label', v.id)
       FROM initial_variants grouped JOIN product_history v ON v.id = grouped.child_event
       WHERE grouped.parent_event = h.id) AS variants,
      CASE WHEN h.event = 'updated' THEN (
        SELECT prev.snapshot FROM product_history prev
        WHERE prev.tenant_id = h.tenant_id AND prev.product_id = h.product_id
          AND prev.branch_id IS NOT DISTINCT FROM h.branch_id AND prev.id < h.id
        ORDER BY prev.id DESC LIMIT 1
      ) END AS previous
    FROM product_history h
    WHERE h.tenant_id = $1 AND (h.catalog_id = $2 OR h.product_id = $2)
      ${branchClause('h', 3)}
      AND NOT EXISTS (SELECT 1 FROM initial_variants WHERE child_event = h.id)
      AND ($4::bigint IS NULL OR h.id ${oldest ? '>' : '<'} $4)
    ORDER BY h.id ${oldest ? 'ASC' : 'DESC'} LIMIT $5
  `, [id, branchId ?? null, cursor ?? null, PAGE_SIZE + 1])
  return {
    items: rows.slice(0, PAGE_SIZE),
    nextCursor: rows.length > PAGE_SIZE ? rows[PAGE_SIZE - 1].eventId : null,
  }
}
