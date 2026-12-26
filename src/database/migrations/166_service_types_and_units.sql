-- 166_service_types_and_units.sql
--
-- A new item is described by garment + category + service + unit:
--   * service_types: Dry Clean, Wash & Fold, … managed by the admin,
--   * billing_units: Piece, Kg, … managed by the admin. Only units the billing code can measure
--     (kg, sq ft, metre) are measured; any other unit is counted,
--   * garment_types remembers its service and the plain garment name, so "Shirt" can be sold as
--     Dry Clean and as Steam Iron at two prices.
-- created_by_vendor_id: NULL = shared with every laundry; set = private to the one that added it.
-- Additive and idempotent. No existing item, category or price is renamed or changed.

CREATE TABLE IF NOT EXISTS service_types (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name                 VARCHAR(60) NOT NULL,
  sort_order           INTEGER NOT NULL DEFAULT 100,
  is_active            BOOLEAN NOT NULL DEFAULT true,
  created_by_vendor_id UUID REFERENCES vendors(id) ON DELETE CASCADE,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_service_types_shared ON service_types (lower(name)) WHERE created_by_vendor_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_service_types_vendor ON service_types (created_by_vendor_id, lower(name)) WHERE created_by_vendor_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS billing_units (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- What garment_types.unit and order_lines.unit store.
  code                 VARCHAR(20) NOT NULL,
  name                 VARCHAR(20) NOT NULL,
  sort_order           INTEGER NOT NULL DEFAULT 100,
  is_active            BOOLEAN NOT NULL DEFAULT true,
  created_by_vendor_id UUID REFERENCES vendors(id) ON DELETE CASCADE,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_billing_units_shared ON billing_units (code) WHERE created_by_vendor_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_billing_units_vendor ON billing_units (created_by_vendor_id, code) WHERE created_by_vendor_id IS NOT NULL;

INSERT INTO service_types (name, sort_order) VALUES
  ('Wash & Fold', 10), ('Wash & Steam Iron', 20), ('Dry Clean', 30), ('Steam Iron', 40), ('Normal Wash & Steam Iron', 50)
ON CONFLICT DO NOTHING;

INSERT INTO billing_units (code, name, sort_order) VALUES
  ('piece', 'Piece', 10), ('kg', 'Kg', 20), ('pair', 'Pair', 30), ('sqft', 'Sq ft', 40), ('meter', 'Metre', 50)
ON CONFLICT DO NOTHING;

ALTER TABLE service_categories ADD COLUMN IF NOT EXISTS created_by_vendor_id UUID REFERENCES vendors(id) ON DELETE SET NULL;
ALTER TABLE garment_types ADD COLUMN IF NOT EXISTS service_type_id UUID REFERENCES service_types(id) ON DELETE SET NULL;
-- The garment without its service: "Shirt" for "Shirt (Steam Iron)". NULL = same as name.
ALTER TABLE garment_types ADD COLUMN IF NOT EXISTS garment_name VARCHAR(255);

-- Everything in a "… Dry Cleaning" category is dry cleaned.
UPDATE garment_types g SET service_type_id = s.id
  FROM service_categories c, service_types s
 WHERE g.service_type_id IS NULL AND c.id = g.category_id AND c.name ILIKE '%dry clean%'
   AND s.name = 'Dry Clean' AND s.created_by_vendor_id IS NULL;

-- The laundry items are named after their service.
UPDATE garment_types g SET service_type_id = s.id
  FROM service_types s
 WHERE g.service_type_id IS NULL AND s.created_by_vendor_id IS NULL
   AND (lower(g.name) = lower(s.name) OR lower(g.name) LIKE lower(s.name) || ' (%');
