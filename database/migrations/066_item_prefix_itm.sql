-- QA ID standard: Item Code, Item ID and SKU ID are ONE series with the prefix ITM (ALP-ITM-00001).
-- Products were registered as PRD in 060/061, so rename the entity, its counters and every issued ID.
-- Safe on any database: with no PRD data it only redefines the entity list and the trigger.

CREATE OR REPLACE FUNCTION public.display_uid_entities()
RETURNS TABLE (entity_type text, table_name name, digits integer, legacy_prefix text, legacy_column text)
LANGUAGE sql
IMMUTABLE
AS $$
  VALUES
    ('SUP', 'suppliers'::name, 5, 'SUP', NULL::text),
    ('BRN', 'branches'::name, 5, 'BRN', NULL),
    ('ITM', 'products'::name, 5, 'ITM', 'item_code'),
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
    WHERE conrelid = 'public.products'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%display_id%'
  LOOP
    EXECUTE format('ALTER TABLE public.products DROP CONSTRAINT %I', v_constraint);
  END LOOP;
END;
$$;

-- The trigger blocks any change to an issued ID, so pause it for this one rewrite.
ALTER TABLE public.products DISABLE TRIGGER set_display_uid;
UPDATE public.products
SET display_id = regexp_replace(display_id, '^([A-Z]{3})-PRD-', '\1-ITM-')
WHERE display_id ~ '^[A-Z]{3}-PRD-[0-9]{5}$';
ALTER TABLE public.products ENABLE TRIGGER set_display_uid;

-- Keep the running counters (numbers are never reused), just under the new name.
UPDATE public.uid_counters SET entity_type = 'ITM' WHERE entity_type = 'PRD';

ALTER TABLE public.products
  ADD CONSTRAINT products_display_id_check
  CHECK (display_id ~ '^[A-Z]{3}-ITM-[0-9]{5}$' AND right(display_id, 5) <> '00000');

DROP TRIGGER IF EXISTS set_display_uid ON public.products;
CREATE TRIGGER set_display_uid
  BEFORE INSERT OR UPDATE OF display_id, tenant_id ON public.products
  FOR EACH ROW EXECUTE FUNCTION public.set_entity_display_id('ITM', 'ITM', 'item_code');
