ALTER TABLE "StockTransferItem" ADD COLUMN "receivedQty" DOUBLE PRECISION NOT NULL DEFAULT 0;
UPDATE "StockTransferItem" i SET "receivedQty" = i.quantity
FROM "StockTransfer" t WHERE t.id = i."transferId" AND t.status = 'COMPLETED';
ALTER TABLE "DailySettlement" ADD COLUMN "cashRefundTotal" DOUBLE PRECISION,
  ADD COLUMN "openingCash" DOUBLE PRECISION, ADD COLUMN "countedCash" DOUBLE PRECISION;
ALTER TABLE "CustomerLedger" ALTER COLUMN "paymentMode" DROP NOT NULL;
