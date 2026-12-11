BEGIN;

ALTER TABLE public.users
  DROP CONSTRAINT IF EXISTS users_display_id_check,
  ADD CONSTRAINT users_display_id_check
    CHECK (display_id IS NULL OR display_id ~ '^[A-Z]{3}-(ADM|STF)-[0-9]{5}$');

-- Branch managers are created as users, so they share the staff counter without
-- requiring a separate staff row for attendance, scheduling or permissions.
CREATE OR REPLACE FUNCTION public.set_admin_display_id()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.display_id := CASE NEW.role_id
      WHEN 2 THEN allocate_display_id(NEW.tenant_id, 'STF')
      WHEN 3 THEN allocate_display_id(NEW.tenant_id, 'ADM')
      ELSE NULL
    END;
  ELSIF OLD.display_id IS NOT NULL AND NEW.display_id IS DISTINCT FROM OLD.display_id THEN
    RAISE EXCEPTION 'An issued user display ID cannot be changed';
  END IF;
  RETURN NEW;
END;
$$;

DO $$
DECLARE
  manager record;
BEGIN
  FOR manager IN
    SELECT u.id, u.tenant_id, s.display_id AS staff_display_id
    FROM public.users u
    LEFT JOIN public.staff s ON s.tenant_id = u.tenant_id AND s.user_id = u.id
    WHERE u.role_id = 2 AND u.display_id IS NULL
    ORDER BY u.tenant_id, u.created_at, u.id
    FOR UPDATE OF u
  LOOP
    UPDATE public.users
    SET display_id = coalesce(manager.staff_display_id, allocate_display_id(manager.tenant_id, 'STF'))
    WHERE id = manager.id AND tenant_id = manager.tenant_id AND display_id IS NULL;
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION public.employee_display_identity(
  p_tenant_id uuid,
  p_user_id uuid,
  p_staff_id uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE sql STABLE
AS $$
  SELECT jsonb_build_object(
    'employeeId', COALESCE(
      CASE WHEN u.role_id = 2 THEN u.display_id END,
      s.display_id,
      'STF-' || upper(replace(COALESCE(s.id, u.id)::text, '-', ''))
    ),
    'fullName', u.full_name,
    'imageUrl', COALESCE(s.image_url, u.image_url),
    'designation', COALESCE(NULLIF(d.name, ''), NULLIF(s.designation, ''), r.name),
    'branchName', b.name,
    'isActive', u.is_active AND COALESCE(s.status NOT IN ('inactive', 'blocked'), true)
  )
  FROM public.users u
  LEFT JOIN public.staff s ON s.user_id = u.id AND s.tenant_id = u.tenant_id
  LEFT JOIN public.designations d ON d.id = s.designation_id AND d.tenant_id = u.tenant_id
  LEFT JOIN public.roles r ON r.id = u.role_id
  LEFT JOIN public.branches b ON b.id = COALESCE(s.branch_id, u.branch_id) AND b.tenant_id = u.tenant_id
  WHERE u.tenant_id = p_tenant_id
    AND ((p_staff_id IS NULL AND u.id = p_user_id) OR s.id = p_staff_id)
  ORDER BY (s.branch_id = u.branch_id) DESC NULLS LAST, s.id
  LIMIT 1
$$;

COMMIT;
