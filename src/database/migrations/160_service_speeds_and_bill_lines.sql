-- 160_service_speeds_and_bill_lines.sql
--
-- Expert Check billing:
--   * service speeds (Regular, Premium Express, …) created by the admin,
--   * each laundry's own on/off switch and percentage,
--   * speed, real weight and garment list saved on every order line,
--   * the flyer's Rs 189/kg wash for towels, bed sheets and pillow covers.
-- Additive and idempotent. Existing orders are untouched.

CREATE TABLE IF NOT EXISTS service_speeds (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name             TEXT NOT NULL,
  description      TEXT,
  -- 6000 = 60% on top of the normal price.
  surcharge_bps    INTEGER NOT NULL DEFAULT 0 CHECK (surcharge_bps BETWEEN 0 AND 50000),
  turnaround_hours INTEGER CHECK (turnaround_hours > 0),
  applies_to_piece  BOOLEAN NOT NULL DEFAULT true,
  applies_to_weight BOOLEAN NOT NULL DEFAULT true,
  -- The normal speed: always offered, never carries a surcharge.
  is_default       BOOLEAN NOT NULL DEFAULT false,
  is_active        BOOLEAN NOT NULL DEFAULT true,
  sort_order       INTEGER NOT NULL DEFAULT 0,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (NOT is_default OR (surcharge_bps = 0 AND is_active AND applies_to_piece AND applies_to_weight))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_service_speeds_default ON service_speeds (is_default) WHERE is_default;
CREATE UNIQUE INDEX IF NOT EXISTS uq_service_speeds_name ON service_speeds (lower(name)) WHERE is_active;

INSERT INTO service_speeds (name, surcharge_bps, turnaround_hours, is_default, sort_order)
SELECT 'Regular', 0, 72, true, 0
 WHERE NOT EXISTS (SELECT 1 FROM service_speeds WHERE is_default);

INSERT INTO service_speeds (name, surcharge_bps, turnaround_hours, sort_order)
SELECT 'Premium Express', 6000, 24, 10
 WHERE NOT EXISTS (SELECT 1 FROM service_speeds WHERE lower(name) = 'premium express');

-- No row = the laundry offers the speed at the admin's percentage.
CREATE TABLE IF NOT EXISTS vendor_service_speeds (
  vendor_id     UUID NOT NULL REFERENCES vendors(id) ON DELETE CASCADE,
  speed_id      UUID NOT NULL REFERENCES service_speeds(id) ON DELETE CASCADE,
  enabled       BOOLEAN NOT NULL DEFAULT true,
  surcharge_bps INTEGER CHECK (surcharge_bps BETWEEN 0 AND 50000),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (vendor_id, speed_id)
);

-- rate_paise stays the price actually charged per unit (speed included), so
-- every existing reader of rate x quantity remains correct. The rest is a
-- snapshot: editing a speed later never reprices an old order.
ALTER TABLE order_lines ADD COLUMN IF NOT EXISTS base_rate_paise     INTEGER;
ALTER TABLE order_lines ADD COLUMN IF NOT EXISTS service_speed_id    UUID REFERENCES service_speeds(id) ON DELETE SET NULL;
ALTER TABLE order_lines ADD COLUMN IF NOT EXISTS service_speed_name  TEXT;
ALTER TABLE order_lines ADD COLUMN IF NOT EXISTS speed_surcharge_bps INTEGER;
-- Exact kg / sq ft. The integer quantity columns hold 1 for these lines.
ALTER TABLE order_lines ADD COLUMN IF NOT EXISTS measured_quantity   NUMERIC(10,3);
-- [{"name": "Shirt", "count": 5}, …] — what is inside a weighed bag.
ALTER TABLE order_lines ADD COLUMN IF NOT EXISTS garment_breakdown   JSONB;
ALTER TABLE order_lines ADD COLUMN IF NOT EXISTS note                TEXT;

DO $$
DECLARE
  cat UUID;
  gid UUID;
BEGIN
  -- The live price-list category first. An older catalogue can still hold its
  -- own "Wash & Steam Iron", so the item name is only the last resort.
  SELECT id INTO cat FROM service_categories
   WHERE slug IN ('laundry-service', 'laundry-services')
   ORDER BY (slug = 'laundry-service') DESC LIMIT 1;
  IF cat IS NULL THEN
    SELECT gt.category_id INTO cat FROM garment_types gt
     WHERE gt.name = 'Wash & Steam Iron' AND gt.is_active AND gt.category_id IS NOT NULL
     ORDER BY gt.created_at DESC LIMIT 1;
  END IF;
  IF cat IS NULL THEN
    RAISE NOTICE 'No laundry category found - Rs 189 item skipped';
    RETURN;
  END IF;

  SELECT id INTO gid FROM garment_types
   WHERE category_id = cat AND name = 'Normal Wash & Steam Iron (Towel, Bedsheet, Pillow Cover)' LIMIT 1;
  IF gid IS NULL THEN
    INSERT INTO garment_types (name, slug, unit, cost_price, default_rate_paise, category_id, is_active)
    VALUES ('Normal Wash & Steam Iron (Towel, Bedsheet, Pillow Cover)', 'normal-wash-steam-iron-linen', 'kg', 189, 18900, cat, true)
    ON CONFLICT (slug) DO NOTHING
    RETURNING id INTO gid;
  END IF;
  IF gid IS NULL THEN RETURN; END IF;

  -- Offer it at Rs 189 to laundries that already sell Wash & Steam Iron.
  -- A laundry that has set its own price for it keeps that price.
  INSERT INTO vendor_service_rates (vendor_service_id, garment_type_id, rate_paise, is_active)
  SELECT vsr.vendor_service_id, gid, 18900, true
    FROM vendor_service_rates vsr
    JOIN vendor_services vs ON vs.id = vsr.vendor_service_id AND vs.deleted_at IS NULL
    JOIN garment_types gt ON gt.id = vsr.garment_type_id
   WHERE gt.category_id = cat AND gt.name = 'Wash & Steam Iron' AND vsr.is_active
  ON CONFLICT (vendor_service_id, garment_type_id) DO NOTHING;
END $$;
