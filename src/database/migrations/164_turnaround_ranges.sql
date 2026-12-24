-- 164_turnaround_ranges.sql
-- Delivery time can be a range ("2–3 days"): the new columns are the lower end, the
-- existing turnaround columns stay the guaranteed upper end. Additive and idempotent.

ALTER TABLE service_speeds ADD COLUMN IF NOT EXISTS turnaround_min_hours INTEGER CHECK (turnaround_min_hours > 0);
ALTER TABLE service_speeds ADD COLUMN IF NOT EXISTS shoe_turnaround_min_hours INTEGER CHECK (shoe_turnaround_min_hours > 0);

-- The Lndry chart: regular clothes 2–3 days, regular shoes 3–4 days.
UPDATE service_speeds SET turnaround_min_hours = 48 WHERE is_default AND turnaround_hours = 72 AND turnaround_min_hours IS NULL;
UPDATE service_speeds SET shoe_turnaround_min_hours = 72 WHERE is_default AND shoe_turnaround_hours = 96 AND shoe_turnaround_min_hours IS NULL;
