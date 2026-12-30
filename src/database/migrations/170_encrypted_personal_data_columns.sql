-- Bank and PAN values are stored encrypted, which is longer than the plain text.
ALTER TABLE vendors ALTER COLUMN bank_account_number TYPE TEXT;
ALTER TABLE vendors ALTER COLUMN bank_ifsc TYPE TEXT;
ALTER TABLE vendors ALTER COLUMN bank_holder_name TYPE TEXT;
ALTER TABLE vendors ALTER COLUMN pan_number TYPE TEXT;

ALTER TABLE vendor_applications ALTER COLUMN bank_account_number TYPE TEXT;
ALTER TABLE vendor_applications ALTER COLUMN bank_ifsc TYPE TEXT;
ALTER TABLE vendor_applications ALTER COLUMN bank_holder_name TYPE TEXT;
ALTER TABLE vendor_applications ALTER COLUMN pan_number TYPE TEXT;

ALTER TABLE rider_profiles ALTER COLUMN bank_account_number TYPE TEXT;
ALTER TABLE rider_profiles ALTER COLUMN bank_ifsc TYPE TEXT;
