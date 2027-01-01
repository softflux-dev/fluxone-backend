// Capacity depends on current component balances in the same branch.
export const bundleCapacity = `
  LEFT JOIN LATERAL (
    SELECT sum(b.quantity) AS units,
      min(CASE WHEN component.status='active' AND b.quantity>0
        THEN greatest(0,floor(component.quantity/b.quantity)) ELSE 0 END) AS capacity
    FROM bundle_items b LEFT JOIN products component
      ON component.id=b.item_id AND component.tenant_id=b.tenant_id AND component.branch_id=p.branch_id
    WHERE b.tenant_id=p.tenant_id AND b.bundle_id=p.id
  ) parts ON p.type='bundle'
`
