-- Entity format configuration for new records and the batch backfill.
CREATE OR REPLACE FUNCTION display_uid_entities()
RETURNS TABLE (entity_type text, table_name name, digits integer, legacy_prefix text, legacy_column text)
LANGUAGE sql
IMMUTABLE
AS $$
  VALUES
    ('SUP', 'suppliers'::name, 5, 'SUP', NULL::text),
    ('BRN', 'branches'::name, 3, 'BRN', NULL),
    ('PRD', 'products'::name, 5, 'ITM', 'item_code'),
    ('LEV', 'leaves'::name, 5, 'LV', NULL),
    ('POL', 'policies'::name, 5, 'POL', NULL),
    ('STF', 'staff'::name, 5, 'STF', NULL),
    ('OFF', 'offers'::name, 5, 'OFF', NULL),
    ('ORD', 'purchase_orders'::name, 5, 'PO', 'order_number'),
    ('RES', 'branch_hardware'::name, 5, 'HW', 'code'),
    ('SAL', 'sales'::name, 5, 'SAL', 'sale_number')
$$;

CREATE OR REPLACE FUNCTION allocate_display_id(p_tenant_id uuid, p_entity_type text)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_prefix text;
  v_digits integer;
  v_number integer;
BEGIN
  SELECT digits INTO STRICT v_digits
  FROM display_uid_entities() WHERE entity_type = p_entity_type;

  SELECT company_prefix INTO v_prefix FROM tenants WHERE id = p_tenant_id;
  IF v_prefix IS NULL THEN
    RETURN NULL;
  END IF;

  INSERT INTO uid_counters AS counter (tenant_id, entity_type, company_prefix, last_value)
  VALUES (p_tenant_id, p_entity_type, v_prefix, 1)
  ON CONFLICT (tenant_id, entity_type)
  DO UPDATE SET last_value = counter.last_value + 1
  WHERE counter.last_value < repeat('9', v_digits)::integer
  RETURNING last_value INTO v_number;

  IF v_number IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'PUID1',
      MESSAGE = format('%s display ID limit reached for this company', p_entity_type);
  END IF;

  RETURN v_prefix || '-' || p_entity_type || '-' || lpad(v_number::text, v_digits, '0');
END;
$$;

-- Keep the Supplier pilot's existing trigger and backfill entry point.
CREATE OR REPLACE FUNCTION allocate_supplier_display_id(p_tenant_id uuid)
RETURNS text
LANGUAGE sql
AS $$
  SELECT allocate_display_id(p_tenant_id, 'SUP')
$$;

CREATE OR REPLACE FUNCTION legacy_display_id(p_row jsonb, p_prefix text, p_column text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN p_prefix = 'SAL' AND nullif(btrim(p_row ->> p_column), '') IS NOT NULL THEN
      CASE WHEN btrim(p_row ->> p_column) ~* '^sal[-_]'
        THEN regexp_replace(upper(btrim(p_row ->> p_column)), '^SAL[-_]', 'SAL-')
        ELSE 'SAL-' || btrim(p_row ->> p_column)
      END
    ELSE coalesce(
      nullif(p_row ->> p_column, ''),
      p_prefix || '-' || upper(left(replace(p_row ->> 'id', '-', ''), 8))
    )
  END
$$;

CREATE OR REPLACE FUNCTION set_entity_display_id()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.display_id := allocate_display_id(NEW.tenant_id, TG_ARGV[0]);
    NEW.legacy_id := legacy_display_id(to_jsonb(NEW), TG_ARGV[1], nullif(TG_ARGV[2], ''));
  ELSIF OLD.display_id IS NOT NULL AND (
    NEW.display_id IS DISTINCT FROM OLD.display_id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
  ) THEN
    RAISE EXCEPTION 'An issued display ID cannot be changed';
  END IF;

  RETURN NEW;
END;
$$;

DO $$
DECLARE
  v_entity record;
BEGIN
  FOR v_entity IN SELECT * FROM display_uid_entities() WHERE entity_type <> 'SUP'
  LOOP
    EXECUTE format(
      'ALTER TABLE %I ADD COLUMN IF NOT EXISTS display_id text UNIQUE CHECK (
        display_id ~ %L AND right(display_id, %s) <> %L
      ), ADD COLUMN IF NOT EXISTS legacy_id text',
      v_entity.table_name, '^[A-Z]{3}-' || v_entity.entity_type || '-[0-9]{' || v_entity.digits || '}$',
      v_entity.digits, repeat('0', v_entity.digits)
    );
    EXECUTE format('DROP TRIGGER IF EXISTS set_display_uid ON %I', v_entity.table_name);
    EXECUTE format(
      'CREATE TRIGGER set_display_uid BEFORE INSERT OR UPDATE OF display_id, tenant_id ON %I
       FOR EACH ROW EXECUTE FUNCTION set_entity_display_id(%L, %L, %L)',
      v_entity.table_name, v_entity.entity_type, v_entity.legacy_prefix, coalesce(v_entity.legacy_column, '')
    );
  END LOOP;
END;
$$;

-- Run one call per transaction and repeat until it returns zero.
CREATE OR REPLACE FUNCTION backfill_display_ids(
  p_tenant_id uuid, p_entity_type text, p_batch_size integer DEFAULT 500
)
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  v_entity record;
  v_id uuid;
  v_count integer := 0;
BEGIN
  IF p_batch_size IS NULL OR p_batch_size < 1 THEN
    RAISE EXCEPTION 'Display ID backfill batch size must be positive';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM tenants WHERE id = p_tenant_id AND company_prefix IS NOT NULL) THEN
    RAISE EXCEPTION 'Assign an approved company prefix before backfilling display IDs';
  END IF;

  SELECT * INTO STRICT v_entity FROM display_uid_entities() WHERE entity_type = p_entity_type;

  FOR v_id IN EXECUTE format(
    'SELECT id FROM %I WHERE tenant_id = $1 AND display_id IS NULL
     ORDER BY id LIMIT $2 FOR UPDATE', v_entity.table_name
  ) USING p_tenant_id, p_batch_size
  LOOP
    EXECUTE format(
      'UPDATE %I AS entity SET display_id = allocate_display_id($1, $2),
        legacy_id = coalesce(legacy_id, legacy_display_id(to_jsonb(entity), $3, $4))
       WHERE id = $5 AND tenant_id = $1',
      v_entity.table_name
    ) USING p_tenant_id, p_entity_type, v_entity.legacy_prefix, v_entity.legacy_column, v_id;
    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END;
$$;
