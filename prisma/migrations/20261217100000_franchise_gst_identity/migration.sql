-- Each franchise is its own GST registration: its bills and e-way bills carry
-- its own GSTIN and address. All nullable, existing rows are untouched.
ALTER TABLE "Franchise" ADD COLUMN IF NOT EXISTS "gstNumber" TEXT;
ALTER TABLE "Franchise" ADD COLUMN IF NOT EXISTS "address" TEXT;
ALTER TABLE "Franchise" ADD COLUMN IF NOT EXISTS "pincode" TEXT;
