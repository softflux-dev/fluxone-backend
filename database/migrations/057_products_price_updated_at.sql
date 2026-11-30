-- Last-write-wins for POS vs IM prices must compare the time the SELLING PRICE last changed,
-- not products.updated_at (which also moves on stock, discount, status, ... edits).
ALTER TABLE products
  ADD COLUMN IF NOT EXISTS price_updated_at TIMESTAMPTZ;

CREATE OR REPLACE FUNCTION set_products_price_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.price_updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_products_price_updated_at ON products;
CREATE TRIGGER trg_products_price_updated_at
  BEFORE UPDATE OF selling_price ON products
  FOR EACH ROW
  WHEN (OLD.selling_price IS DISTINCT FROM NEW.selling_price)
  EXECUTE FUNCTION set_products_price_updated_at();
