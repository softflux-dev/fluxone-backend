-- One snapshot per committed product state, including writes from stock and POS flows.
CREATE TABLE IF NOT EXISTS product_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  product_id uuid NOT NULL,
  catalog_id uuid NOT NULL,
  branch_id uuid,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  event text NOT NULL CHECK (event IN ('created','updated','baseline','deleted')),
  snapshot jsonb NOT NULL
);
ALTER TABLE product_history ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS product_history_catalog_idx ON product_history(tenant_id, catalog_id, id DESC);
CREATE INDEX IF NOT EXISTS product_history_item_idx ON product_history(tenant_id, product_id, id DESC);

-- Freeze related labels and rates so later edits cannot rewrite old prices.
CREATE OR REPLACE FUNCTION product_history_snapshot(p products)
RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT (to_jsonb(p) - ARRAY['updated_at','price_updated_at','tenant_id']) ||
    jsonb_build_object(
      'category', c.name, 'subcategory', sc.name,
      'offer_name', o.name, 'offer_percent', o.percent,
      'last_purchase_vendor_name', ls.company_name,
      'current_purchase_vendor_name', cs.company_name,
      'tax_percent', tax.rate, 'taxes', tax.items,
      'final_price', round(p.selling_price * (1 - coalesce(p.discount_percent,o.percent,0)/100)
                           * (1 + tax.rate/100), 0),
      'bundle_items', (
        SELECT jsonb_agg(jsonb_build_object('item_id', b.item_id, 'quantity', b.quantity) ORDER BY b.item_id)
        FROM bundle_items b WHERE b.tenant_id=p.tenant_id AND b.bundle_id=p.id
      ),
      'variant_options', (
        SELECT jsonb_agg(to_jsonb(v) - ARRAY['id','tenant_id','product_id'] ORDER BY v.sort_order)
        FROM product_variant_options v WHERE v.tenant_id=p.tenant_id AND v.product_id=p.id
      )
    )
  FROM (
    SELECT coalesce(sum(t.rate_percent),0) AS rate,
      jsonb_agg(jsonb_build_object('id',t.id,'name',t.name,'rate',t.rate_percent) ORDER BY t.id) AS items
    FROM product_taxes pt JOIN taxes t ON t.id=pt.tax_id AND t.tenant_id=pt.tenant_id
    WHERE pt.tenant_id=p.tenant_id AND pt.product_id=p.id
  ) tax
  LEFT JOIN offers o ON o.id=p.offer_id AND o.tenant_id=p.tenant_id
  LEFT JOIN suppliers ls ON ls.id=p.last_purchase_supplier_id AND ls.tenant_id=p.tenant_id
  LEFT JOIN suppliers cs ON cs.id=p.current_purchase_supplier_id AND cs.tenant_id=p.tenant_id
  LEFT JOIN categories c ON c.id=p.category_id AND c.tenant_id=p.tenant_id
  LEFT JOIN categories sc ON sc.id=p.subcategory_id AND sc.tenant_id=p.tenant_id
$$;

CREATE OR REPLACE FUNCTION capture_product_state(company uuid, item uuid)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  current_item products%ROWTYPE;
  previous product_history%ROWTYPE;
  data jsonb;
BEGIN
  SELECT * INTO current_item FROM products WHERE tenant_id=company AND id=item;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT * INTO previous FROM product_history
    WHERE tenant_id=company AND product_id=item ORDER BY id DESC LIMIT 1;
  data := product_history_snapshot(current_item);
  IF previous.snapshot IS NOT DISTINCT FROM data AND previous.event <> 'deleted' THEN RETURN; END IF;
  INSERT INTO product_history(tenant_id,product_id,catalog_id,branch_id,event,snapshot)
  VALUES(company,item,coalesce(current_item.parent_id,item),current_item.branch_id,
    CASE WHEN previous.id IS NULL OR previous.event='deleted' THEN 'created' ELSE 'updated' END,data);
END $$;

CREATE OR REPLACE FUNCTION log_catalog_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  company uuid := coalesce(NEW.tenant_id, OLD.tenant_id);
  item uuid;
BEGIN
  IF TG_TABLE_NAME='products' THEN
    IF TG_OP='DELETE' THEN
      INSERT INTO product_history(tenant_id,product_id,catalog_id,branch_id,event,snapshot)
      SELECT tenant_id, product_id, catalog_id, branch_id, 'deleted', snapshot FROM product_history
      WHERE tenant_id=company AND product_id=OLD.id AND EXISTS (SELECT 1 FROM tenants WHERE id=company)
      ORDER BY id DESC LIMIT 1;
    ELSE
      PERFORM capture_product_state(company,NEW.id);
    END IF;
  ELSIF TG_TABLE_NAME='bundle_items' THEN
    IF TG_OP <> 'INSERT' THEN PERFORM capture_product_state(company,OLD.bundle_id); END IF;
    IF TG_OP <> 'DELETE' THEN PERFORM capture_product_state(company,NEW.bundle_id); END IF;
  ELSIF TG_TABLE_NAME IN ('product_taxes','product_variant_options') THEN
    IF TG_OP <> 'INSERT' THEN PERFORM capture_product_state(company,OLD.product_id); END IF;
    IF TG_OP <> 'DELETE' THEN PERFORM capture_product_state(company,NEW.product_id); END IF;
  ELSE
    FOR item IN
      SELECT id FROM products WHERE tenant_id=company AND (
        (TG_TABLE_NAME='offers' AND offer_id=NEW.id) OR
        (TG_TABLE_NAME='suppliers' AND NEW.id IN (current_purchase_supplier_id,last_purchase_supplier_id)) OR
        (TG_TABLE_NAME='categories' AND NEW.id IN (category_id,subcategory_id)))
      UNION
      SELECT product_id FROM product_taxes WHERE TG_TABLE_NAME='taxes' AND tenant_id=company AND tax_id=NEW.id
    LOOP
      PERFORM capture_product_state(company,item);
    END LOOP;
  END IF;
  RETURN NULL;
END $$;

-- Defer until all child rows (taxes, SKU options and components) have been saved.
DO $$
DECLARE
  relation_name text;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY['products','product_taxes','bundle_items','product_variant_options',
                                        'offers','taxes','suppliers','categories'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS product_history_change ON %I', relation_name);
    EXECUTE format('CREATE CONSTRAINT TRIGGER product_history_change AFTER %s ON %I
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION log_catalog_change()',
      CASE WHEN relation_name IN ('offers','taxes','suppliers','categories') THEN 'UPDATE'
           ELSE 'INSERT OR UPDATE OR DELETE' END, relation_name);
  END LOOP;
END $$;

-- Existing products have no trustworthy creation snapshot.
INSERT INTO product_history(tenant_id,product_id,catalog_id,branch_id,event,snapshot)
SELECT p.tenant_id,p.id,coalesce(p.parent_id,p.id),p.branch_id,'baseline',product_history_snapshot(p)
FROM products p WHERE NOT EXISTS (
  SELECT 1 FROM product_history h WHERE h.tenant_id=p.tenant_id AND h.product_id=p.id
);
