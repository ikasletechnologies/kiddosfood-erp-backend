-- Each branch keeps its own vendors. NULL = HQ's vendor (every existing vendor),
-- the same convention InventoryItem.franchiseId uses. Orders, receipts, bills,
-- payments, returns and the ledger all hang on a vendor, so they follow it.
ALTER TABLE "Vendor" ADD COLUMN IF NOT EXISTS "franchiseId" TEXT;
ALTER TABLE "PurchaseRequest" ADD COLUMN IF NOT EXISTS "franchiseId" TEXT;

CREATE INDEX IF NOT EXISTS "Vendor_franchiseId_idx" ON "Vendor"("franchiseId");
CREATE INDEX IF NOT EXISTS "PurchaseRequest_franchiseId_idx" ON "PurchaseRequest"("franchiseId");

ALTER TABLE "Vendor" ADD CONSTRAINT "Vendor_franchiseId_fkey" FOREIGN KEY ("franchiseId") REFERENCES "Franchise"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PurchaseRequest" ADD CONSTRAINT "PurchaseRequest_franchiseId_fkey" FOREIGN KEY ("franchiseId") REFERENCES "Franchise"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A bill number is the vendor's own: unique per vendor, not across every vendor
-- of every branch. Looser than the old index, so existing rows always satisfy it.
DROP INDEX IF EXISTS "VendorInvoice_invoiceNumber_key";
CREATE UNIQUE INDEX IF NOT EXISTS "VendorInvoice_vendorId_invoiceNumber_key" ON "VendorInvoice"("vendorId", "invoiceNumber");
