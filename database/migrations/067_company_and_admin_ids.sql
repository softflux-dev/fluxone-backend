-- Same ID format for the company and its Company Admin as for every other record: CCC-PPP-NNNNN.
--   company        FLX-CMP-00001   (one company per company code, so always 00001)
--   company admin  FLX-ADM-00001   (own counter per company, numbered oldest-first)
-- CMP and ADM are additions to the QA prefix list and need PM sign-off.

-- 1. The allocator also knows ADM (the 10 QA series stay in display_uid_entities()).
CREATE OR REPLACE FUNCTION allocate_display_id(p_tenant_id uuid, p_entity_type text)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_prefix text;
  v_digits integer;
  v_number integer;
BEGIN
  SELECT e.digits INTO STRICT v_digits
  FROM (SELECT entity_type, digits FROM display_uid_entities() UNION ALL SELECT 'ADM', 5) e
  WHERE e.entity_type = p_entity_type;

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

-- 2. Company ID
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS display_id text;

CREATE OR REPLACE FUNCTION set_company_display_id()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.display_id IS NOT NULL AND NEW.display_id IS DISTINCT FROM OLD.display_id THEN
    RAISE EXCEPTION 'An issued company ID cannot be changed';
  END IF;
  IF NEW.company_prefix IS NOT NULL AND (TG_OP = 'INSERT' OR OLD.display_id IS NULL) THEN
    NEW.display_id := NEW.company_prefix || '-CMP-00001';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tenants_z_company_display_id ON tenants;
CREATE TRIGGER tenants_z_company_display_id
  BEFORE INSERT OR UPDATE ON tenants
  FOR EACH ROW EXECUTE FUNCTION set_company_display_id();

UPDATE tenants SET display_id = company_prefix || '-CMP-00001' WHERE display_id IS NULL AND company_prefix IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tenants_display_id_check') THEN
    ALTER TABLE tenants ADD CONSTRAINT tenants_display_id_check CHECK (display_id ~ '^[A-Z]{3}-CMP-00001$');
  END IF;
END;
$$;
CREATE UNIQUE INDEX IF NOT EXISTS tenants_display_id_key ON tenants (display_id);

-- 3. Company Admin ID (only users with role 3)
ALTER TABLE users ADD COLUMN IF NOT EXISTS display_id text;

CREATE OR REPLACE FUNCTION set_admin_display_id()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.role_id = 3 THEN
      NEW.display_id := allocate_display_id(NEW.tenant_id, 'ADM');
    ELSE
      NEW.display_id := NULL;
    END IF;
  ELSIF OLD.display_id IS NOT NULL AND NEW.display_id IS DISTINCT FROM OLD.display_id THEN
    RAISE EXCEPTION 'An issued admin ID cannot be changed';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS users_set_admin_display_id ON users;
CREATE TRIGGER users_set_admin_display_id
  BEFORE INSERT OR UPDATE OF display_id ON users
  FOR EACH ROW EXECUTE FUNCTION set_admin_display_id();

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT id, tenant_id FROM users WHERE role_id = 3 AND display_id IS NULL ORDER BY tenant_id, created_at, id LOOP
    UPDATE users SET display_id = allocate_display_id(r.tenant_id, 'ADM') WHERE id = r.id;
  END LOOP;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_display_id_check') THEN
    ALTER TABLE users ADD CONSTRAINT users_display_id_check CHECK (display_id IS NULL OR display_id ~ '^[A-Z]{3}-ADM-[0-9]{5}$');
  END IF;
END;
$$;
CREATE UNIQUE INDEX IF NOT EXISTS users_display_id_key ON users (display_id) WHERE display_id IS NOT NULL;
