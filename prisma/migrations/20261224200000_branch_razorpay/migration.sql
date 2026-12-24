CREATE TABLE "BranchRazorpay" (
  "franchiseId" TEXT NOT NULL,
  "keyId" TEXT NOT NULL,
  "keySecret" TEXT NOT NULL,
  "webhookSecret" TEXT,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "updatedBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "BranchRazorpay_pkey" PRIMARY KEY ("franchiseId"),
  CONSTRAINT "BranchRazorpay_franchiseId_fkey" FOREIGN KEY ("franchiseId") REFERENCES "Franchise"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
ALTER TABLE "OnlinePayment" ADD COLUMN "collectorId" TEXT;
