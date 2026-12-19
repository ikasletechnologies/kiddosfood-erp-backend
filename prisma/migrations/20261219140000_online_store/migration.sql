-- Orders from the online store. Only adds tables and columns; existing rows are not changed.
ALTER TABLE "InventoryReservation" ALTER COLUMN "franchiseOrderId" DROP NOT NULL;
ALTER TABLE "InventoryReservation" ADD COLUMN "onlineOrderId" TEXT;

CREATE TABLE "OnlineOrder" (
    "id" TEXT NOT NULL,
    "storeOrderId" TEXT NOT NULL,
    "orderNumber" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'NEW',
    "customerName" TEXT NOT NULL,
    "customerPhone" TEXT,
    "customerEmail" TEXT,
    "address" JSONB NOT NULL,
    "subtotal" DOUBLE PRECISION NOT NULL,
    "discount" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "deliveryFee" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "total" DOUBLE PRECISION NOT NULL,
    "paymentRef" TEXT,
    "notes" TEXT,
    "courierName" TEXT,
    "trackingNumber" TEXT,
    "problem" TEXT,
    "erpOrderId" TEXT,
    "storeStatus" TEXT,
    "syncError" TEXT,
    "placedAt" TIMESTAMP(3) NOT NULL,
    "packedAt" TIMESTAMP(3),
    "shippedAt" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "OnlineOrder_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "OnlineOrderItem" (
    "id" TEXT NOT NULL,
    "onlineOrderId" TEXT NOT NULL,
    "storeItemId" TEXT,
    "sku" TEXT,
    "name" TEXT NOT NULL,
    "quantity" DOUBLE PRECISION NOT NULL,
    "unitPrice" DOUBLE PRECISION NOT NULL,
    "productId" TEXT,
    CONSTRAINT "OnlineOrderItem_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "OnlineOrder_storeOrderId_key" ON "OnlineOrder"("storeOrderId");
CREATE UNIQUE INDEX "OnlineOrder_orderNumber_key" ON "OnlineOrder"("orderNumber");
CREATE UNIQUE INDEX "OnlineOrder_erpOrderId_key" ON "OnlineOrder"("erpOrderId");
CREATE INDEX "OnlineOrder_status_placedAt_idx" ON "OnlineOrder"("status", "placedAt");
CREATE INDEX "OnlineOrderItem_onlineOrderId_idx" ON "OnlineOrderItem"("onlineOrderId");
CREATE UNIQUE INDEX "InventoryReservation_onlineOrderId_key" ON "InventoryReservation"("onlineOrderId");

ALTER TABLE "OnlineOrderItem" ADD CONSTRAINT "OnlineOrderItem_onlineOrderId_fkey" FOREIGN KEY ("onlineOrderId") REFERENCES "OnlineOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InventoryReservation" ADD CONSTRAINT "InventoryReservation_onlineOrderId_fkey" FOREIGN KEY ("onlineOrderId") REFERENCES "OnlineOrder"("id") ON DELETE SET NULL ON UPDATE CASCADE;
