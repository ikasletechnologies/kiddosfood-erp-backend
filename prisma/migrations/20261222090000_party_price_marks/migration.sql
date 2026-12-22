-- Party marks that select a product's Upcountry Franchise / White Label price.
-- Off for every existing party, so nobody's price changes.
ALTER TABLE "Franchise" ADD COLUMN "isUpcountry" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Customer" ADD COLUMN "isWhiteLabel" BOOLEAN NOT NULL DEFAULT false;
