-- 165_speed_vendor_type_rules.sql
-- The admin can switch an express type off, or give it other delivery times, for one vendor
-- type (STANDARD / PARTNER / EXCLUSIVE). A type that is missing here, or a blank time, follows
-- the speed itself, so nothing changes until the admin sets something. Additive and idempotent.
--   {"STANDARD": {"enabled": false}, "EXCLUSIVE": {"turnaroundHours": 6}}

ALTER TABLE service_speeds ADD COLUMN IF NOT EXISTS vendor_type_rules JSONB NOT NULL DEFAULT '{}'::jsonb;
