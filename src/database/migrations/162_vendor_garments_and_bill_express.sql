-- Admin permission for a laundry to add its own priced items.
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS can_add_garments BOOLEAN NOT NULL DEFAULT false;

-- NULL = shared catalogue item; set = private to the laundry that added it.
ALTER TABLE garment_types ADD COLUMN IF NOT EXISTS created_by_vendor_id UUID REFERENCES vendors(id) ON DELETE SET NULL;

-- The express/regular choice made on an Expert Check bill; applied to the order when the customer accepts.
ALTER TABLE order_reconciliations ADD COLUMN IF NOT EXISTS express_type JSONB;
