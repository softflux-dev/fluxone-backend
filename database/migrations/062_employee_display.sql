CREATE OR REPLACE FUNCTION employee_display_identity(
  p_tenant_id uuid,
  p_user_id uuid,
  p_staff_id uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE sql STABLE
AS $$
  SELECT jsonb_build_object(
    'employeeId', COALESCE(s.display_id,
      'STF-' || upper(replace(COALESCE(s.id, u.id)::text, '-', ''))),
    'fullName', u.full_name,
    'imageUrl', COALESCE(s.image_url, u.image_url),
    'designation', COALESCE(NULLIF(d.name, ''), NULLIF(s.designation, ''), r.name),
    'branchName', b.name,
    'isActive', u.is_active AND COALESCE(s.status NOT IN ('inactive', 'blocked'), true)
  )
  FROM users u
  LEFT JOIN staff s ON s.user_id = u.id AND s.tenant_id = u.tenant_id
  LEFT JOIN designations d ON d.id = s.designation_id AND d.tenant_id = u.tenant_id
  LEFT JOIN roles r ON r.id = u.role_id
  LEFT JOIN branches b ON b.id = COALESCE(s.branch_id, u.branch_id) AND b.tenant_id = u.tenant_id
  WHERE u.tenant_id = p_tenant_id
    AND ((p_staff_id IS NULL AND u.id = p_user_id) OR s.id = p_staff_id)
  ORDER BY (s.branch_id = u.branch_id) DESC NULLS LAST, s.id
  LIMIT 1
$$;

CREATE OR REPLACE FUNCTION historical_employee_display(p_snapshot jsonb, p_current jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE
AS $$
  SELECT CASE
    WHEN p_snapshot IS NULL THEN p_current
    ELSE p_snapshot || jsonb_build_object(
      'removed', p_current IS NULL,
      'isActive', COALESCE(p_current -> 'isActive', p_snapshot -> 'isActive')
    )
  END;
$$;

ALTER TABLE sales ADD COLUMN employee_snapshot jsonb;
ALTER TABLE activity_logs ADD COLUMN employee_snapshot jsonb;
ALTER TABLE inventory_ledger ADD COLUMN employee_snapshot jsonb;
ALTER TABLE pos_price_changes ADD COLUMN employee_snapshot jsonb;

-- Preserve recorded names when backfilling older log and pricing entries.
UPDATE activity_logs
SET employee_snapshot = employee_display_identity(tenant_id, actor_user_id)
  || jsonb_build_object('fullName', actor_name)
WHERE actor_user_id IS NOT NULL;

UPDATE sales
SET employee_snapshot = employee_display_identity(tenant_id, NULL, staff_id)
WHERE staff_id IS NOT NULL;

UPDATE pos_price_changes
SET employee_snapshot = employee_display_identity(tenant_id, changed_by_user_id)
  || CASE WHEN changed_by_name IS NOT NULL
      THEN jsonb_build_object('fullName', changed_by_name) ELSE '{}'::jsonb END
WHERE changed_by_user_id IS NOT NULL;

UPDATE inventory_ledger
SET employee_snapshot = employee_display_identity(tenant_id, created_by)
WHERE created_by IS NOT NULL;

CREATE OR REPLACE FUNCTION capture_employee_display_snapshot()
RETURNS trigger LANGUAGE plpgsql
AS $$
DECLARE
  v_actor_id uuid := (to_jsonb(NEW) ->> TG_ARGV[0])::uuid;
  v_actor_name text;
BEGIN
  IF v_actor_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF (to_jsonb(OLD) ->> TG_ARGV[0])::uuid IS NOT DISTINCT FROM v_actor_id THEN
      RETURN NEW;
    END IF;
  END IF;

  IF TG_ARGV[0] = 'staff_id' THEN
    NEW.employee_snapshot := employee_display_identity(NEW.tenant_id, NULL, v_actor_id);
  ELSE
    NEW.employee_snapshot := employee_display_identity(NEW.tenant_id, v_actor_id);
  END IF;

  IF TG_NARGS > 1 AND NEW.employee_snapshot IS NOT NULL THEN
    v_actor_name := NULLIF(to_jsonb(NEW) ->> TG_ARGV[1], '');
    IF v_actor_name IS NOT NULL THEN
      NEW.employee_snapshot := NEW.employee_snapshot || jsonb_build_object('fullName', v_actor_name);
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER sales_employee_snapshot
BEFORE INSERT OR UPDATE OF staff_id ON sales
FOR EACH ROW EXECUTE FUNCTION capture_employee_display_snapshot('staff_id');

CREATE TRIGGER logs_employee_snapshot
BEFORE INSERT OR UPDATE OF actor_user_id ON activity_logs
FOR EACH ROW EXECUTE FUNCTION capture_employee_display_snapshot('actor_user_id', 'actor_name');

CREATE TRIGGER inventory_ledger_employee_snapshot
BEFORE INSERT OR UPDATE OF created_by ON inventory_ledger
FOR EACH ROW EXECUTE FUNCTION capture_employee_display_snapshot('created_by');

CREATE TRIGGER price_change_employee_snapshot
BEFORE INSERT OR UPDATE OF changed_by_user_id ON pos_price_changes
FOR EACH ROW EXECUTE FUNCTION capture_employee_display_snapshot('changed_by_user_id', 'changed_by_name');
