-- 163_percent_express_and_open_items.sql
--
--   * express speeds can be a flat fee or a percentage of the items in that group,
--     chosen by the admin and overridable by each laundry (percent lives in surcharge_bps),
--   * shoes have their own delivery time,
--   * laundries add their own items without waiting for an admin.
-- Additive and idempotent. Amounts customers pay do not change until a fee_type is switched.

ALTER TABLE service_speeds ADD COLUMN IF NOT EXISTS fee_type TEXT NOT NULL DEFAULT 'FLAT'
  CHECK (fee_type IN ('FLAT', 'PERCENT'));
ALTER TABLE service_speeds ADD COLUMN IF NOT EXISTS shoe_turnaround_hours INTEGER CHECK (shoe_turnaround_hours > 0);
ALTER TABLE vendor_service_speeds ADD COLUMN IF NOT EXISTS fee_type TEXT CHECK (fee_type IN ('FLAT', 'PERCENT'));
UPDATE vendor_service_speeds SET fee_type = 'FLAT' WHERE fee_type IS NULL AND fee_paise IS NOT NULL;

-- Delivery times from the Lndry turnaround chart.
UPDATE service_speeds SET shoe_turnaround_hours = 96 WHERE is_default AND shoe_turnaround_hours IS NULL;
UPDATE service_speeds SET shoe_turnaround_hours = 48, turnaround_hours = COALESCE(turnaround_hours, 24)
 WHERE lower(name) = 'premium express' AND shoe_turnaround_hours IS NULL;
UPDATE service_speeds SET shoe_turnaround_hours = 24, turnaround_hours = COALESCE(turnaround_hours, 8)
 WHERE lower(name) = 'super express' AND shoe_turnaround_hours IS NULL;

ALTER TABLE vendors ALTER COLUMN can_add_garments SET DEFAULT true;
UPDATE vendors SET can_add_garments = true WHERE NOT can_add_garments;
