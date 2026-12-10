BEGIN;

-- Some databases recorded 060 before Branch and Product were registered.
CREATE OR REPLACE FUNCTION public.display_uid_entities()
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

ALTER TABLE public.branches
  ADD COLUMN IF NOT EXISTS display_id text UNIQUE
    CHECK (display_id ~ '^[A-Z]{3}-BRN-[0-9]{3}$' AND right(display_id, 3) <> '000'),
  ADD COLUMN IF NOT EXISTS legacy_id text;

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS display_id text UNIQUE
    CHECK (display_id ~ '^[A-Z]{3}-PRD-[0-9]{5}$' AND right(display_id, 5) <> '00000'),
  ADD COLUMN IF NOT EXISTS legacy_id text;

DROP TRIGGER IF EXISTS set_display_uid ON public.branches;
CREATE TRIGGER set_display_uid
  BEFORE INSERT OR UPDATE OF display_id, tenant_id ON public.branches
  FOR EACH ROW EXECUTE FUNCTION public.set_entity_display_id('BRN', 'BRN', '');

DROP TRIGGER IF EXISTS set_display_uid ON public.products;
CREATE TRIGGER set_display_uid
  BEFORE INSERT OR UPDATE OF display_id, tenant_id ON public.products
  FOR EACH ROW EXECUTE FUNCTION public.set_entity_display_id('PRD', 'ITM', 'item_code');

COMMIT;
