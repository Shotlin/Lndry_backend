-- 167_vendor_own_services.sql
-- The admin sets each service for one vendor: given or not, its price and its delivery times,
-- and can create a service that only one vendor has. Vendors keep what they offer today, at the
-- price they have today. Additive and idempotent.

-- NULL = shared by all vendors; set = only this vendor has it.
ALTER TABLE service_speeds ADD COLUMN IF NOT EXISTS vendor_id UUID REFERENCES vendors(id) ON DELETE CASCADE;

-- Two vendors may each have their own "Night Express".
DROP INDEX IF EXISTS uq_service_speeds_name;
CREATE UNIQUE INDEX IF NOT EXISTS uq_service_speeds_shared_name ON service_speeds (lower(name)) WHERE is_active AND vendor_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_service_speeds_vendor_name ON service_speeds (vendor_id, lower(name)) WHERE is_active AND vendor_id IS NOT NULL;

-- given: NULL follows the vendor type's rule, true/false is the admin's choice for this vendor.
-- A blank time follows the vendor type, then the service itself.
ALTER TABLE vendor_service_speeds ADD COLUMN IF NOT EXISTS given BOOLEAN;
ALTER TABLE vendor_service_speeds ADD COLUMN IF NOT EXISTS turnaround_hours          INTEGER CHECK (turnaround_hours > 0);
ALTER TABLE vendor_service_speeds ADD COLUMN IF NOT EXISTS turnaround_min_hours      INTEGER CHECK (turnaround_min_hours > 0);
ALTER TABLE vendor_service_speeds ADD COLUMN IF NOT EXISTS shoe_turnaround_hours     INTEGER CHECK (shoe_turnaround_hours > 0);
ALTER TABLE vendor_service_speeds ADD COLUMN IF NOT EXISTS shoe_turnaround_min_hours INTEGER CHECK (shoe_turnaround_min_hours > 0);
