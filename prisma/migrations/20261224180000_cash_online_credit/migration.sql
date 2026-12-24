ALTER TYPE "PaymentMode" ADD VALUE 'ONLINE';

CREATE TABLE "OnlinePayment" (
  "id" TEXT NOT NULL,
  "purpose" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'CREATED',
  "mode" TEXT NOT NULL,
  "amountPaise" INTEGER NOT NULL,
  "franchiseId" TEXT,
  "targetId" TEXT,
  "payload" JSONB,
  "description" TEXT NOT NULL,
  "razorpayOrderId" TEXT,
  "paymentLinkId" TEXT,
  "paymentLinkUrl" TEXT,
  "razorpayPaymentId" TEXT,
  "feePaise" INTEGER,
  "feeExpenseId" TEXT,
  "refundId" TEXT,
  "problem" TEXT,
  "resultId" TEXT,
  "resultNumber" TEXT,
  "createdById" TEXT,
  "createdBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "paidAt" TIMESTAMP(3),
  "postedAt" TIMESTAMP(3),
  CONSTRAINT "OnlinePayment_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "OnlinePayment_razorpayOrderId_key" ON "OnlinePayment"("razorpayOrderId");
CREATE UNIQUE INDEX "OnlinePayment_paymentLinkId_key" ON "OnlinePayment"("paymentLinkId");
CREATE UNIQUE INDEX "OnlinePayment_razorpayPaymentId_key" ON "OnlinePayment"("razorpayPaymentId");
CREATE INDEX "OnlinePayment_status_createdAt_idx" ON "OnlinePayment"("status", "createdAt");
CREATE INDEX "OnlinePayment_targetId_idx" ON "OnlinePayment"("targetId");
