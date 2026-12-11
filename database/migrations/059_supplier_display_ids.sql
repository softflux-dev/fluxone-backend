ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS company_prefix text UNIQUE
    CHECK (company_prefix ~ '^[A-Z]{3}$');

-- Retain counters after deletions so an issued company prefix and number stay reserved.
CREATE TABLE IF NOT EXISTS uid_counters (
  tenant_id uuid NOT NULL,
  entity_type text NOT NULL,
  company_prefix text NOT NULL CHECK (company_prefix ~ '^[A-Z]{3}$'),
  last_value integer NOT NULL CHECK (last_value BETWEEN 1 AND 99999),
  PRIMARY KEY (tenant_id, entity_type),
  UNIQUE (company_prefix, entity_type)
);

ALTER TABLE suppliers
  ADD COLUMN IF NOT EXISTS display_id text UNIQUE
    CHECK (display_id ~ '^[A-Z]{3}-SUP-[0-9]{5}$' AND right(display_id, 5) <> '00000'),
  ADD COLUMN IF NOT EXISTS legacy_id text;

CREATE OR REPLACE FUNCTION protect_company_uid_prefix()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.company_prefix IS NOT NULL AND NEW.company_prefix IS DISTINCT FROM OLD.company_prefix THEN
      RAISE EXCEPTION 'An assigned company prefix cannot be changed';
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1 FROM uid_counters
    WHERE company_prefix = NEW.company_prefix AND tenant_id <> NEW.id
  ) THEN
    RAISE EXCEPTION 'Company prefix % has already been issued', NEW.company_prefix;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tenants_protect_uid_prefix ON tenants;
CREATE TRIGGER tenants_protect_uid_prefix
  BEFORE INSERT OR UPDATE OF company_prefix ON tenants
  FOR EACH ROW EXECUTE FUNCTION protect_company_uid_prefix();

CREATE OR REPLACE FUNCTION allocate_supplier_display_id(p_tenant_id uuid)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_prefix text;
  v_number integer;
BEGIN
  SELECT company_prefix INTO v_prefix FROM tenants WHERE id = p_tenant_id;
  IF v_prefix IS NULL THEN
    RETURN NULL;
  END IF;

  INSERT INTO uid_counters AS counter (tenant_id, entity_type, company_prefix, last_value)
  VALUES (p_tenant_id, 'SUP', v_prefix, 1)
  ON CONFLICT (tenant_id, entity_type)
  DO UPDATE SET last_value = counter.last_value + 1
  WHERE counter.last_value < 99999
  RETURNING last_value INTO v_number;

  IF v_number IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'PUID1', MESSAGE = 'Supplier ID limit reached for this company';
  END IF;

  RETURN v_prefix || '-SUP-' || lpad(v_number::text, 5, '0');
END;
$$;

CREATE OR REPLACE FUNCTION set_supplier_display_id()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.legacy_id := 'SUP-' || upper(left(replace(NEW.id::text, '-', ''), 8));
    NEW.display_id := allocate_supplier_display_id(NEW.tenant_id);
  ELSIF OLD.display_id IS NOT NULL AND (
    NEW.display_id IS DISTINCT FROM OLD.display_id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
  ) THEN
    RAISE EXCEPTION 'An issued supplier ID cannot be changed';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS suppliers_set_display_id ON suppliers;
CREATE TRIGGER suppliers_set_display_id
  BEFORE INSERT OR UPDATE OF display_id, tenant_id ON suppliers
  FOR EACH ROW EXECUTE FUNCTION set_supplier_display_id();

-- Run in batches for each tenant after its approved prefix is assigned.
CREATE OR REPLACE FUNCTION backfill_supplier_display_ids(p_tenant_id uuid, p_batch_size integer DEFAULT 500)
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  v_supplier_id uuid;
  v_count integer := 0;
BEGIN
  IF p_batch_size IS NULL OR p_batch_size < 1 THEN
    RAISE EXCEPTION 'Supplier ID backfill batch size must be positive';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM tenants WHERE id = p_tenant_id AND company_prefix IS NOT NULL) THEN
    RAISE EXCEPTION 'Assign an approved company prefix before backfilling supplier IDs';
  END IF;

  FOR v_supplier_id IN
    SELECT id FROM suppliers
    WHERE tenant_id = p_tenant_id AND display_id IS NULL
    ORDER BY created_at, id
    LIMIT p_batch_size
    FOR UPDATE
  LOOP
    UPDATE suppliers
    SET display_id = allocate_supplier_display_id(p_tenant_id),
        legacy_id = coalesce(legacy_id, 'SUP-' || upper(left(replace(id::text, '-', ''), 8)))
    WHERE id = v_supplier_id;
    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END;
$$;
