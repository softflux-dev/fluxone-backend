-- Company prefix is now derived from the company name and assigned automatically.
-- Existing records are numbered oldest-first in this same migration.

-- A prefix is free when no other company holds it and no counter ever issued it.
CREATE OR REPLACE FUNCTION company_prefix_available(p_prefix text, p_tenant_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  SELECT NOT EXISTS (SELECT 1 FROM tenants WHERE company_prefix = p_prefix AND id <> p_tenant_id)
     AND NOT EXISTS (SELECT 1 FROM uid_counters WHERE company_prefix = p_prefix AND tenant_id <> p_tenant_id)
$$;

-- First three letters of the name (A-Z only, padded with X). On a clash, try
-- first two letters + a later letter, then first letter + two later letters,
-- then scan AAA..ZZZ so assignment always succeeds (names with no Latin letters end up here).
CREATE OR REPLACE FUNCTION derive_company_prefix(p_name text, p_tenant_id uuid)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_letters text := regexp_replace(upper(coalesce(p_name, '')), '[^A-Z]', '', 'g');
  v_n integer;
  v_candidate text;
  v_i integer;
  v_j integer;
BEGIN
  IF length(v_letters) < 3 THEN v_letters := rpad(v_letters, 3, 'X'); END IF; -- rpad would also truncate longer names
  v_n := length(v_letters);

  v_candidate := left(v_letters, 3);
  IF company_prefix_available(v_candidate, p_tenant_id) THEN RETURN v_candidate; END IF;

  FOR v_j IN 4..v_n LOOP
    v_candidate := left(v_letters, 2) || substr(v_letters, v_j, 1);
    IF company_prefix_available(v_candidate, p_tenant_id) THEN RETURN v_candidate; END IF;
  END LOOP;

  FOR v_i IN 2..v_n - 1 LOOP
    FOR v_j IN v_i + 1..v_n LOOP
      v_candidate := left(v_letters, 1) || substr(v_letters, v_i, 1) || substr(v_letters, v_j, 1);
      IF company_prefix_available(v_candidate, p_tenant_id) THEN RETURN v_candidate; END IF;
    END LOOP;
  END LOOP;

  FOR v_i IN 0..17575 LOOP
    v_candidate := chr(65 + v_i / 676) || chr(65 + (v_i / 26) % 26) || chr(65 + v_i % 26);
    IF company_prefix_available(v_candidate, p_tenant_id) THEN RETURN v_candidate; END IF;
  END LOOP;

  RAISE EXCEPTION 'No company prefix is left to assign';
END;
$$;

-- New companies get a prefix on insert unless one is supplied. The lock keeps two
-- simultaneous sign-ups from choosing the same prefix. Named so it fires before
-- tenants_protect_uid_prefix.
CREATE OR REPLACE FUNCTION assign_company_prefix()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.company_prefix IS NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('company_prefix'));
    NEW.company_prefix := derive_company_prefix(NEW.name, NEW.id);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tenants_a_assign_uid_prefix ON tenants;
CREATE TRIGGER tenants_a_assign_uid_prefix
  BEFORE INSERT ON tenants
  FOR EACH ROW EXECUTE FUNCTION assign_company_prefix();

-- Same as 060, plus: a company that somehow still has no prefix gets one now
-- instead of silently issuing NULL IDs.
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
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_prefix IS NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('company_prefix'));
    UPDATE tenants SET company_prefix = derive_company_prefix(name, id)
    WHERE id = p_tenant_id AND company_prefix IS NULL;
    SELECT company_prefix INTO v_prefix FROM tenants WHERE id = p_tenant_id;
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

-- Same as 060, but numbers rows oldest-first (060 ordered by random UUID).
CREATE OR REPLACE FUNCTION backfill_display_ids(
  p_tenant_id uuid, p_entity_type text, p_batch_size integer DEFAULT 500
)
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  v_entity record;
  v_id uuid;
  v_order text;
  v_count integer := 0;
BEGIN
  IF p_batch_size IS NULL OR p_batch_size < 1 THEN
    RAISE EXCEPTION 'Display ID backfill batch size must be positive';
  END IF;

  SELECT * INTO STRICT v_entity FROM display_uid_entities() WHERE entity_type = p_entity_type;

  -- offers has no timestamp, so it falls back to id order.
  v_order := CASE WHEN EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = v_entity.table_name AND column_name = 'created_at'
  ) THEN 'created_at, id' ELSE 'id' END;

  FOR v_id IN EXECUTE format(
    'SELECT id FROM %I WHERE tenant_id = $1 AND display_id IS NULL
     ORDER BY %s LIMIT $2 FOR UPDATE', v_entity.table_name, v_order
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

-- Prefix every company (oldest company gets first pick on a clash), then number
-- every module oldest-first. Safe to call again: it only touches rows still unnumbered.
CREATE OR REPLACE FUNCTION backfill_all_display_ids()
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  v_tenant record;
  v_entity record;
  v_batch integer;
  v_total integer := 0;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('company_prefix'));

  FOR v_tenant IN SELECT id, name FROM tenants ORDER BY created_at, id LOOP
    UPDATE tenants SET company_prefix = derive_company_prefix(v_tenant.name, v_tenant.id)
    WHERE id = v_tenant.id AND company_prefix IS NULL;

    FOR v_entity IN SELECT entity_type FROM display_uid_entities() LOOP
      LOOP
        v_batch := backfill_display_ids(v_tenant.id, v_entity.entity_type, 1000);
        v_total := v_total + v_batch;
        EXIT WHEN v_batch = 0;
      END LOOP;
    END LOOP;
  END LOOP;

  RETURN v_total;
END;
$$;

SELECT backfill_all_display_ids();
