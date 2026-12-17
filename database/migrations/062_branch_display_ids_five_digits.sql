-- Branch IDs use 5 digits like every other module: FLX-BRN-00001.
-- Safe to run on any database: on one that already uses 5 digits it changes nothing.

CREATE OR REPLACE FUNCTION public.display_uid_entities()
RETURNS TABLE (entity_type text, table_name name, digits integer, legacy_prefix text, legacy_column text)
LANGUAGE sql
IMMUTABLE
AS $$
  VALUES
    ('SUP', 'suppliers'::name, 5, 'SUP', NULL::text),
    ('BRN', 'branches'::name, 5, 'BRN', NULL),
    ('PRD', 'products'::name, 5, 'ITM', 'item_code'),
    ('LEV', 'leaves'::name, 5, 'LV', NULL),
    ('POL', 'policies'::name, 5, 'POL', NULL),
    ('STF', 'staff'::name, 5, 'STF', NULL),
    ('OFF', 'offers'::name, 5, 'OFF', NULL),
    ('ORD', 'purchase_orders'::name, 5, 'PO', 'order_number'),
    ('RES', 'branch_hardware'::name, 5, 'HW', 'code'),
    ('SAL', 'sales'::name, 5, 'SAL', 'sale_number')
$$;

DO $$
DECLARE
  v_constraint text;
BEGIN
  FOR v_constraint IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.branches'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%display_id%'
  LOOP
    EXECUTE format('ALTER TABLE public.branches DROP CONSTRAINT %I', v_constraint);
  END LOOP;
END;
$$;

-- The trigger blocks any change to an issued ID, so pause it for this one rewrite.
ALTER TABLE public.branches DISABLE TRIGGER set_display_uid;
UPDATE public.branches
SET display_id = left(display_id, 8) || lpad(right(display_id, 3), 5, '0')
WHERE display_id ~ '^[A-Z]{3}-BRN-[0-9]{3}$';
ALTER TABLE public.branches ENABLE TRIGGER set_display_uid;

ALTER TABLE public.branches
  ADD CONSTRAINT branches_display_id_check
  CHECK (display_id ~ '^[A-Z]{3}-BRN-[0-9]{5}$' AND right(display_id, 5) <> '00000');
