-- Batch cost tracking: each sold unit records the cost of the batch it came from,
-- and each price batch remembers which stock-in ledger row created it.
ALTER TABLE sale_items
  ADD COLUMN IF NOT EXISTS unit_cost NUMERIC(12,2);

ALTER TABLE product_price_layers
  ADD COLUMN IF NOT EXISTS source_ledger_id UUID REFERENCES inventory_ledger(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_price_layers_source_ledger
  ON product_price_layers (tenant_id, source_ledger_id);
