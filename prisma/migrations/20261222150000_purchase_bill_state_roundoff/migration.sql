-- Place of supply and round-off of a purchase bill. Existing bills keep their
-- amounts: no state was recorded for them, and nothing was rounded.
ALTER TABLE "VendorInvoice" ADD COLUMN "stateOfSupply" TEXT;
ALTER TABLE "VendorInvoice" ADD COLUMN "roundOff" DOUBLE PRECISION NOT NULL DEFAULT 0;
