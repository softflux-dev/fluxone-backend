CREATE SEQUENCE pos_invoice_history_order AS bigint;

ALTER TABLE sales
  ADD COLUMN invoice_id TEXT,
  ADD COLUMN original_invoice_id TEXT,
  ADD COLUMN invoice_history_order BIGINT,
  ADD COLUMN invoice_details JSONB NOT NULL DEFAULT '{}',
  ADD CONSTRAINT sales_invoice_id_key UNIQUE (invoice_id),
  ADD CONSTRAINT sales_branch_invoice_id_key UNIQUE (tenant_id, branch_id, invoice_id),
  ADD CONSTRAINT sales_original_invoice_fk FOREIGN KEY (tenant_id, branch_id, original_invoice_id)
    REFERENCES sales (tenant_id, branch_id, invoice_id),
  ADD CONSTRAINT sales_invoice_document_check CHECK (
    (invoice_id IS NULL AND original_invoice_id IS NULL AND invoice_history_order IS NULL) OR
    (invoice_id IS NOT NULL AND invoice_id ~ '^[A-Z0-9]{8}$' AND invoice_history_order IS NOT NULL
      AND ((invoice_type = 'sale' AND original_invoice_id IS NULL) OR
        (invoice_type IN ('return', 'exchange') AND original_invoice_id IS NOT NULL
          AND original_invoice_id <> invoice_id)))
  );

CREATE INDEX sales_invoice_history_idx ON sales (tenant_id, branch_id, invoice_history_order)
  WHERE invoice_id IS NOT NULL;
CREATE INDEX sales_original_invoice_idx ON sales (tenant_id, branch_id, original_invoice_id)
  WHERE original_invoice_id IS NOT NULL;
CREATE UNIQUE INDEX sales_document_event_idx ON sales (pos_event_id)
  WHERE invoice_id IS NOT NULL AND pos_event_id IS NOT NULL;

ALTER TABLE sale_items
  ADD COLUMN original_item_id UUID REFERENCES sale_items(id),
  ADD COLUMN invoice_item_details JSONB NOT NULL DEFAULT '{}';
CREATE INDEX sale_items_original_item_idx ON sale_items (original_item_id)
  WHERE original_item_id IS NOT NULL;

ALTER TABLE pos_sync_events
  ADD COLUMN invoice_contract_version SMALLINT NOT NULL DEFAULT 1,
  ADD COLUMN invoice_acknowledgment JSONB;
ALTER TABLE auth_sessions ADD COLUMN invoice_contract_version SMALLINT NOT NULL DEFAULT 1;

-- This subset has no POS receipt identity to reconcile. Preserve historical adjustments as-is.
DO $$
DECLARE
  candidate RECORD;
BEGIN
  FOR candidate IN SELECT id FROM sales
    WHERE pos_event_id IS NULL AND sale_number IS NULL AND original_sale_number IS NULL
      AND invoice_type = 'sale' AND status = 'completed' AND display_id IS NOT NULL
    ORDER BY created_at, id
  LOOP
    LOOP
      BEGIN
        UPDATE sales SET invoice_id = upper(left(gen_random_uuid()::text, 8)),
          invoice_history_order = nextval('pos_invoice_history_order')
        WHERE id = candidate.id;
        EXIT;
      EXCEPTION WHEN unique_violation THEN
        -- A generated backfill ID collided. Retry with fresh randomness.
      END;
    END LOOP;
  END LOOP;
END $$;

ALTER TABLE sales DROP CONSTRAINT sales_display_id_key;
CREATE UNIQUE INDEX sales_root_display_id_key ON sales (display_id) WHERE original_invoice_id IS NULL;

CREATE FUNCTION set_sales_invoice_display_id() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.original_invoice_id IS NULL THEN
      NEW.display_id := allocate_display_id(NEW.tenant_id, 'SAL');
    ELSE
      SELECT parent.display_id INTO NEW.display_id FROM sales parent
      WHERE parent.tenant_id = NEW.tenant_id AND parent.branch_id = NEW.branch_id
        AND parent.invoice_id = NEW.original_invoice_id AND parent.invoice_type = 'sale'
        AND parent.original_invoice_id IS NULL;
      IF NEW.display_id IS NULL THEN
        RAISE EXCEPTION 'Original invoice must be a numbered sale in the same branch';
      END IF;
    END IF;
    NEW.legacy_id := legacy_display_id(to_jsonb(NEW), 'SAL', 'sale_number');
    IF NEW.invoice_id IS NOT NULL THEN
      NEW.invoice_history_order := nextval('pos_invoice_history_order');
    END IF;
  ELSIF (OLD.display_id IS NOT NULL AND (NEW.display_id, NEW.tenant_id) IS DISTINCT FROM (OLD.display_id, OLD.tenant_id))
    OR (OLD.invoice_id IS NOT NULL AND (NEW.invoice_id, NEW.original_invoice_id, NEW.invoice_type, NEW.branch_id, NEW.invoice_history_order)
      IS DISTINCT FROM (OLD.invoice_id, OLD.original_invoice_id, OLD.invoice_type, OLD.branch_id, OLD.invoice_history_order)) THEN
    RAISE EXCEPTION 'Issued invoice identifiers cannot change';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER set_display_uid ON sales;
CREATE TRIGGER set_display_uid BEFORE INSERT OR UPDATE OF display_id, tenant_id, branch_id,
  invoice_id, original_invoice_id, invoice_type, invoice_history_order ON sales
  FOR EACH ROW EXECUTE FUNCTION set_sales_invoice_display_id();
