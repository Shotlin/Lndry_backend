-- Default prices so a newly added vendor service starts priced instead of 0.
ALTER TABLE garment_types ADD COLUMN IF NOT EXISTS default_rate_paise INTEGER CHECK (default_rate_paise >= 0);
ALTER TABLE service_categories ADD COLUMN IF NOT EXISTS default_price NUMERIC(10,2) CHECK (default_price >= 0.01);

-- Seed from the earliest priced vendor.
UPDATE garment_types gt SET default_rate_paise = src.rate_paise
  FROM (SELECT DISTINCT ON (vsr.garment_type_id) vsr.garment_type_id, vsr.rate_paise
          FROM vendor_service_rates vsr
          JOIN vendor_services vs ON vs.id = vsr.vendor_service_id
          JOIN vendors v ON v.id = vs.vendor_id
         WHERE vsr.rate_paise > 0
         ORDER BY vsr.garment_type_id, v.created_at) src
 WHERE gt.id = src.garment_type_id AND gt.default_rate_paise IS NULL;

UPDATE service_categories sc SET default_price = src.price
  FROM (SELECT DISTINCT ON (vs.category_id) vs.category_id, vs.price
          FROM vendor_services vs
          JOIN vendors v ON v.id = vs.vendor_id
         WHERE vs.price > 0 AND vs.deleted_at IS NULL
         ORDER BY vs.category_id, v.created_at) src
 WHERE sc.id = src.category_id AND sc.default_price IS NULL;
