BEGIN;

-- Internal UUIDs remain the primary and foreign keys. This registry issues
-- browser-facing references for records that do not already have an issued ID.
CREATE TABLE web_record_identifiers (
  record_id uuid PRIMARY KEY,
  tenant_id uuid REFERENCES tenants(id) ON DELETE CASCADE,
  display_id text NOT NULL UNIQUE CHECK (display_id ~ '^[A-Z]{3}-[A-Z]{3}-[0-9]{5}$')
);

CREATE TABLE web_record_id_counters (
  company_prefix text NOT NULL,
  entity_type text NOT NULL,
  last_value integer NOT NULL CHECK (last_value BETWEEN 1 AND 99999),
  PRIMARY KEY (company_prefix, entity_type)
);

-- Every entry describes a real record. Only the UUID lookup is exposed to the
-- issuer, so arbitrary UUIDs in text or stale links cannot receive new IDs.
CREATE VIEW web_record_sources AS
  SELECT id, id AS tenant_id, 'CMP'::text AS entity_type, display_id FROM tenants
  UNION ALL SELECT id, tenant_id, 'BRN', display_id FROM branches
  UNION ALL SELECT id, tenant_id, 'STF', display_id FROM staff
  UNION ALL SELECT id, tenant_id, 'ITM', display_id FROM products
  UNION ALL SELECT DISTINCT creation_batch_id, tenant_id, 'BAT', NULL
    FROM products WHERE creation_batch_id IS NOT NULL
  UNION ALL SELECT id, tenant_id, 'SAL', display_id FROM sales
  UNION ALL SELECT id, tenant_id, 'ORD', display_id FROM purchase_orders
  UNION ALL SELECT id, tenant_id, 'SUP', display_id FROM suppliers
  UNION ALL SELECT id, tenant_id, 'LEV', display_id FROM leaves
  UNION ALL SELECT id, tenant_id, 'POL', display_id FROM policies
  UNION ALL SELECT id, tenant_id, 'OFF', display_id FROM offers
  UNION ALL SELECT id, tenant_id, 'RES', display_id FROM branch_hardware
  UNION ALL SELECT u.id, u.tenant_id, 'USR',
    CASE WHEN NOT EXISTS (
      SELECT 1 FROM staff s WHERE s.tenant_id = u.tenant_id AND s.display_id = u.display_id
    ) THEN u.display_id END
    FROM users u
  UNION ALL SELECT id, tenant_id, 'CAT', NULL FROM categories
  UNION ALL SELECT id, tenant_id, 'TAX', NULL FROM taxes
  UNION ALL SELECT id, tenant_id, 'DSG', NULL FROM designations
  UNION ALL SELECT id, tenant_id, 'ATT', NULL FROM attendance
  UNION ALL SELECT id, tenant_id, 'HOL', NULL FROM holiday_schedules
  UNION ALL SELECT id, tenant_id, 'HLD', NULL FROM holidays
  UNION ALL SELECT id, tenant_id, 'HSA', NULL FROM holiday_schedule_staff
  UNION ALL SELECT id, tenant_id, 'LOG', NULL FROM activity_logs
  UNION ALL SELECT id, tenant_id, 'NTF', NULL FROM notifications
  UNION ALL SELECT id, tenant_id, 'MOV', NULL FROM inventory_ledger
  UNION ALL SELECT id, tenant_id, 'REQ', NULL FROM stock_requests
  UNION ALL SELECT id, tenant_id, 'VTP', NULL FROM variant_types
  UNION ALL SELECT id, tenant_id, 'VVL', NULL FROM variant_values
  UNION ALL SELECT id, tenant_id, 'VOP', NULL FROM product_variant_options
  UNION ALL SELECT id, tenant_id, 'SCL', NULL FROM item_scales
  UNION ALL SELECT id, tenant_id, 'SCS', NULL FROM scoring_scales
  UNION ALL SELECT id, tenant_id, 'SCR', NULL FROM scoring_criteria
  UNION ALL SELECT id, tenant_id, 'SCV', NULL FROM scoring_scale_versions
  UNION ALL SELECT i.id, v.tenant_id, 'SCI', NULL
    FROM scoring_scale_version_items i JOIN scoring_scale_versions v ON v.id = i.version_id
  UNION ALL SELECT id, tenant_id, 'PFS', NULL FROM performance_scores
  UNION ALL SELECT id, tenant_id, 'PEV', NULL FROM performance_evaluations
  UNION ALL SELECT i.id, e.tenant_id, 'PEI', NULL
    FROM performance_evaluation_items i JOIN performance_evaluations e ON e.id = i.evaluation_id
  UNION ALL SELECT id, tenant_id, 'SLI', NULL FROM sale_items
  UNION ALL SELECT id, tenant_id, 'POI', NULL FROM purchase_order_items
  UNION ALL SELECT id, tenant_id, 'POS', NULL FROM purchase_order_suppliers
  UNION ALL SELECT id, tenant_id, 'RCV', NULL FROM purchase_order_receivals
  UNION ALL SELECT id, tenant_id, 'RCI', NULL FROM purchase_order_receival_items
  UNION ALL SELECT id, tenant_id, 'POE', NULL FROM purchase_order_events
  UNION ALL SELECT id, tenant_id, 'INV', NULL FROM purchase_order_invoices
  UNION ALL SELECT id, tenant_id, 'IVI', NULL FROM purchase_order_invoice_items
  UNION ALL SELECT id, tenant_id, 'BIL', NULL FROM billing_invoices
  UNION ALL SELECT id, tenant_id, 'SUB', NULL FROM tenant_subscriptions
  UNION ALL SELECT id, tenant_id, 'PCM', NULL FROM pos_price_changes
  UNION ALL SELECT id, tenant_id, 'PPL', NULL FROM product_price_layers
  UNION ALL SELECT id, tenant_id, 'CTR', NULL FROM pos_counters
  UNION ALL SELECT id, tenant_id, 'SYN', NULL FROM pos_sync_events
  UNION ALL SELECT id, tenant_id, 'HWD', NULL FROM hardware_devices
  UNION ALL SELECT id, tenant_id, 'HAL', NULL FROM hardware_allocations
  UNION ALL SELECT id, tenant_id, 'EXR', NULL FROM exchange_rates
  UNION ALL SELECT id, tenant_id, 'CUE', NULL FROM currency_change_events
  UNION ALL SELECT id, tenant_id, 'PCR', NULL FROM profile_change_requests
  UNION ALL SELECT id, tenant_id, 'SES', NULL FROM auth_sessions
  UNION ALL SELECT id, NULL::uuid, 'SAD', NULL FROM super_admins
  UNION ALL SELECT id, NULL::uuid, 'SAS', NULL FROM super_admin_sessions;

CREATE FUNCTION resolve_or_issue_web_record_ids(
  p_record_ids uuid[],
  p_tenant_id uuid,
  p_platform boolean
) RETURNS TABLE (record_id uuid, display_id text)
LANGUAGE plpgsql
AS $$
DECLARE
  candidate record;
  issued_id text;
  next_number integer;
  prefix text;
BEGIN
  FOR candidate IN
    SELECT source.id, source.tenant_id, source.entity_type, source.display_id, t.company_prefix
    FROM web_record_sources source
    LEFT JOIN tenants t ON t.id = source.tenant_id
    WHERE source.id = ANY(p_record_ids)
      AND (p_platform OR source.tenant_id = p_tenant_id)
      AND NOT EXISTS (SELECT 1 FROM web_record_identifiers saved WHERE saved.record_id = source.id)
    ORDER BY source.tenant_id, source.entity_type, source.id
  LOOP
    -- Serialize issuance for the same record across concurrent web responses.
    PERFORM pg_advisory_xact_lock(hashtextextended(candidate.id::text, 0));
    CONTINUE WHEN EXISTS (SELECT 1 FROM web_record_identifiers saved WHERE saved.record_id = candidate.id);

    issued_id := candidate.display_id;
    IF issued_id IS NULL THEN
      -- These types already have a native allocator and sequence.
      CONTINUE WHEN candidate.entity_type IN ('CMP', 'BRN', 'STF', 'ITM', 'SAL', 'ORD', 'SUP', 'LEV', 'POL', 'OFF', 'RES');
      prefix := CASE WHEN candidate.tenant_id IS NULL THEN 'SYS' ELSE candidate.company_prefix END;
      CONTINUE WHEN prefix IS NULL;
      INSERT INTO web_record_id_counters AS counter (company_prefix, entity_type, last_value)
      VALUES (prefix, candidate.entity_type, 1)
      ON CONFLICT (company_prefix, entity_type)
      DO UPDATE SET last_value = counter.last_value + 1 WHERE counter.last_value < 99999
      RETURNING counter.last_value INTO next_number;
      CONTINUE WHEN next_number IS NULL;
      issued_id := prefix || '-' || candidate.entity_type || '-' || lpad(next_number::text, 5, '0');
    END IF;

    INSERT INTO web_record_identifiers (record_id, tenant_id, display_id)
    VALUES (candidate.id, candidate.tenant_id, issued_id)
    ON CONFLICT ON CONSTRAINT web_record_identifiers_pkey DO NOTHING;
  END LOOP;

  RETURN QUERY
    SELECT saved.record_id, saved.display_id
    FROM web_record_identifiers saved
    WHERE saved.record_id = ANY(p_record_ids) AND (p_platform OR saved.tenant_id = p_tenant_id);
END;
$$;

COMMIT;
