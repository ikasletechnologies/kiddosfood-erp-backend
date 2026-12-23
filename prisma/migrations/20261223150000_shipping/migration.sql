-- CreateTable
CREATE TABLE "ShippingPickupLocation" (
    "id" TEXT NOT NULL,
    "nickname" VARCHAR(36) NOT NULL,
    "warehouseId" TEXT,
    "franchiseId" TEXT,
    "contactName" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "address2" TEXT,
    "city" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "pincode" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "providerId" TEXT,
    "providerStatus" TEXT NOT NULL DEFAULT 'NOT_REGISTERED',
    "providerError" TEXT,
    "createdBy" TEXT NOT NULL,
    "updatedBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ShippingPickupLocation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProductShippingSize" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "weightGrams" INTEGER NOT NULL,
    "lengthCm" DOUBLE PRECISION NOT NULL,
    "breadthCm" DOUBLE PRECISION NOT NULL,
    "heightCm" DOUBLE PRECISION NOT NULL,
    "updatedBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProductShippingSize_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Shipment" (
    "id" TEXT NOT NULL,
    "shipmentNumber" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "sourceType" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "sourceNumber" TEXT NOT NULL,
    "activeKey" TEXT,
    "parentShipmentId" TEXT,
    "franchiseId" TEXT,
    "receiverFranchiseId" TEXT,
    "customerId" TEXT,
    "dealerId" TEXT,
    "pickupLocationId" TEXT,
    "pickupSnapshot" JSONB NOT NULL,
    "toName" TEXT NOT NULL,
    "toPhone" TEXT NOT NULL,
    "toEmail" TEXT NOT NULL,
    "toAddress" TEXT NOT NULL,
    "toAddress2" TEXT,
    "toCity" TEXT NOT NULL,
    "toState" TEXT NOT NULL,
    "toPincode" TEXT NOT NULL,
    "items" JSONB NOT NULL,
    "declaredValue" DOUBLE PRECISION NOT NULL,
    "weightGrams" INTEGER NOT NULL,
    "lengthCm" DOUBLE PRECISION NOT NULL,
    "breadthCm" DOUBLE PRECISION NOT NULL,
    "heightCm" DOUBLE PRECISION NOT NULL,
    "paymentMode" TEXT NOT NULL DEFAULT 'PREPAID',
    "bookingMode" TEXT NOT NULL DEFAULT 'MANUAL',
    "courierId" INTEGER,
    "courierName" TEXT,
    "quotedCharge" DOUBLE PRECISION,
    "chargedAmount" DOUBLE PRECISION,
    "etd" TEXT,
    "providerOrderId" TEXT,
    "providerShipmentId" TEXT,
    "awb" TEXT,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "statusAt" TIMESTAMP(3),
    "statusLabel" TEXT,
    "lastError" TEXT,
    "pendingAction" TEXT,
    "processingAt" TIMESTAMP(3),
    "pickupScheduledAt" TIMESTAMP(3),
    "pickupToken" TEXT,
    "labelUrl" TEXT,
    "manifestUrl" TEXT,
    "trackingUrl" TEXT,
    "ewbNumber" TEXT,
    "ndrReason" TEXT,
    "ndrAttempts" INTEGER NOT NULL DEFAULT 0,
    "deliveredAt" TIMESTAMP(3),
    "cancelReason" TEXT,
    "cancelledAt" TIMESTAMP(3),
    "cancelledBy" TEXT,
    "stockReturnNotedAt" TIMESTAMP(3),
    "stockReturnNotedBy" TEXT,
    "createdBy" TEXT NOT NULL,
    "bookedBy" TEXT,
    "updatedBy" TEXT,
    "lastTrackedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Shipment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ShipmentEvent" (
    "id" TEXT NOT NULL,
    "shipmentId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "providerStatusId" INTEGER,
    "label" TEXT NOT NULL,
    "location" TEXT,
    "remarks" TEXT,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "source" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ShipmentEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ShippingWebhookEvent" (
    "id" TEXT NOT NULL,
    "bodyHash" TEXT NOT NULL,
    "awb" TEXT,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'RECEIVED',
    "error" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),

    CONSTRAINT "ShippingWebhookEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ShippingPickupLocation_nickname_key" ON "ShippingPickupLocation"("nickname");

-- CreateIndex
CREATE UNIQUE INDEX "ProductShippingSize_productId_key" ON "ProductShippingSize"("productId");

-- CreateIndex
CREATE UNIQUE INDEX "Shipment_shipmentNumber_key" ON "Shipment"("shipmentNumber");

-- CreateIndex
CREATE UNIQUE INDEX "Shipment_activeKey_key" ON "Shipment"("activeKey");

-- CreateIndex
CREATE UNIQUE INDEX "Shipment_awb_key" ON "Shipment"("awb");

-- CreateIndex
CREATE INDEX "Shipment_status_idx" ON "Shipment"("status");

-- CreateIndex
CREATE INDEX "Shipment_franchiseId_createdAt_idx" ON "Shipment"("franchiseId", "createdAt");

-- CreateIndex
CREATE INDEX "Shipment_receiverFranchiseId_idx" ON "Shipment"("receiverFranchiseId");

-- CreateIndex
CREATE INDEX "Shipment_sourceType_sourceId_idx" ON "Shipment"("sourceType", "sourceId");

-- CreateIndex
CREATE UNIQUE INDEX "ShipmentEvent_shipmentId_dedupeKey_key" ON "ShipmentEvent"("shipmentId", "dedupeKey");

-- CreateIndex
CREATE UNIQUE INDEX "ShippingWebhookEvent_bodyHash_key" ON "ShippingWebhookEvent"("bodyHash");

-- AddForeignKey
ALTER TABLE "ShippingPickupLocation" ADD CONSTRAINT "ShippingPickupLocation_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShippingPickupLocation" ADD CONSTRAINT "ShippingPickupLocation_franchiseId_fkey" FOREIGN KEY ("franchiseId") REFERENCES "Franchise"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductShippingSize" ADD CONSTRAINT "ProductShippingSize_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Shipment" ADD CONSTRAINT "Shipment_parentShipmentId_fkey" FOREIGN KEY ("parentShipmentId") REFERENCES "Shipment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Shipment" ADD CONSTRAINT "Shipment_pickupLocationId_fkey" FOREIGN KEY ("pickupLocationId") REFERENCES "ShippingPickupLocation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShipmentEvent" ADD CONSTRAINT "ShipmentEvent_shipmentId_fkey" FOREIGN KEY ("shipmentId") REFERENCES "Shipment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
