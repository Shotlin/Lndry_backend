-- 161_express_types_flat_fee.sql
--
-- Express types (Premium Express, Super Express, …) are flat rupee fees the customer
-- picks at checkout, not a percentage of the items. The admin creates them, each laundry
-- switches them on/off and may charge its own amount. Additive and idempotent.

ALTER TABLE service_speeds ADD COLUMN IF NOT EXISTS fee_paise INTEGER NOT NULL DEFAULT 0
  CHECK (fee_paise BETWEEN 0 AND 10000000);
ALTER TABLE vendor_service_speeds ADD COLUMN IF NOT EXISTS fee_paise INTEGER
  CHECK (fee_paise BETWEEN 0 AND 10000000);

-- The percentage model is retired: every type is billed by its flat fee.
UPDATE service_speeds SET surcharge_bps = 0 WHERE surcharge_bps <> 0;
UPDATE vendor_service_speeds SET surcharge_bps = NULL WHERE surcharge_bps IS NOT NULL;

UPDATE service_speeds SET fee_paise = 5900
 WHERE lower(name) = 'premium express' AND NOT is_default AND fee_paise = 0;

INSERT INTO service_speeds (name, fee_paise, sort_order)
SELECT 'Super Express', 12000, 20
 WHERE NOT EXISTS (SELECT 1 FROM service_speeds WHERE lower(name) = 'super express' AND is_active);

ALTER TABLE service_speeds DROP CONSTRAINT IF EXISTS service_speeds_check;
ALTER TABLE service_speeds ADD CONSTRAINT service_speeds_check
  CHECK (NOT is_default OR (fee_paise = 0 AND surcharge_bps = 0 AND is_active AND applies_to_piece AND applies_to_weight));
