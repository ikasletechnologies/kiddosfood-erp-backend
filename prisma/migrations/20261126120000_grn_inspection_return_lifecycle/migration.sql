-- GRN inspection, PO-line delivery reconciliation and GRN-rejection return lifecycle.
-- Additive only: new nullable / defaulted columns, indexes and foreign keys,
-- plus backfills that recompute existing data under the new rules.

-- ── GoodsReceipt: delivery reference, notes, idempotency key, creator ──────
ALTER TABLE "GoodsReceipt"
  ADD COLUMN "vendorReference" TEXT,
  ADD COLUMN "notes" TEXT,
  ADD COLUMN "idempotencyKey" TEXT,
  ADD COLUMN "createdById" TEXT;
CREATE UNIQUE INDEX "GoodsReceipt_idempotencyKey_key" ON "GoodsReceipt"("idempotencyKey");

-- ── GoodsReceiptItem: receipt type, per-line rejection reason, inspection notes ─
ALTER TABLE "GoodsReceiptItem"
  ADD COLUMN "receiptType" TEXT NOT NULL DEFAULT 'ORDER',
  ADD COLUMN "rejectionReason" TEXT,
  ADD COLUMN "inspectionNotes" TEXT;

-- ── PurchaseReturn: lifecycle fields ─────────────────────────────────────────
ALTER TABLE "PurchaseReturn"
  ADD COLUMN "approvedAt" TIMESTAMP(3),
  ADD COLUMN "dispatchedAt" TIMESTAMP(3),
  ADD COLUMN "dispatchReference" TEXT,
  ADD COLUMN "vendorAcknowledgedAt" TIMESTAMP(3),
  ADD COLUMN "resolution" TEXT,
  ADD COLUMN "creditNoteRef" TEXT,
  ADD COLUMN "completedAt" TIMESTAMP(3),
  ADD COLUMN "createdById" TEXT;

-- ── PurchaseReturnItem: links to the PO line and GRN line ───────────────────
ALTER TABLE "PurchaseReturnItem"
  ADD COLUMN "poItemId" TEXT,
  ADD COLUMN "grnItemId" TEXT,
  ADD COLUMN "reason" TEXT,
  ADD COLUMN "replacementReceivedQty" DOUBLE PRECISION NOT NULL DEFAULT 0;
CREATE INDEX "PurchaseReturnItem_poItemId_idx" ON "PurchaseReturnItem"("poItemId");
CREATE INDEX "PurchaseReturnItem_grnItemId_idx" ON "PurchaseReturnItem"("grnItemId");
ALTER TABLE "PurchaseReturnItem" ADD CONSTRAINT "PurchaseReturnItem_poItemId_fkey"
  FOREIGN KEY ("poItemId") REFERENCES "ProcurementOrderItem"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "PurchaseReturnItem" ADD CONSTRAINT "PurchaseReturnItem_grnItemId_fkey"
  FOREIGN KEY ("grnItemId") REFERENCES "GoodsReceiptItem"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ── Backfill 1: link existing GRN-rejection return lines to their GRN / PO line ─
UPDATE "PurchaseReturnItem" ri
SET "grnItemId" = m.grn_item_id, "poItemId" = m.po_item_id
FROM (
  SELECT DISTINCT ON (ri2.id) ri2.id AS return_item_id, gi.id AS grn_item_id, gi."poItemId" AS po_item_id
  FROM "PurchaseReturnItem" ri2
  JOIN "PurchaseReturn" pr ON pr.id = ri2."returnId"
  JOIN "GoodsReceiptItem" gi ON gi."grnId" = pr."goodsReceiptId"
  WHERE pr."returnSource" = 'GRN_REJECTION'
    AND gi."rejectedQty" > 0
    AND (gi."materialId" = ri2."materialId" OR ri2."materialId" IS NULL)
  ORDER BY ri2.id, gi.id
) m
WHERE ri.id = m.return_item_id AND ri."grnItemId" IS NULL;

UPDATE "PurchaseReturn" SET "completedAt" = "updatedAt" WHERE status = 'COMPLETED' AND "completedAt" IS NULL;

-- ── Backfill 2: PO line delivery counters under the new rule ────────────────
-- receivedQty = delivered against the order (accepted + rejected) on posted
-- (COMPLETED) or fully rejected (REJECTED) GRNs; pendingQty = ordered - delivered.
-- Rejected goods no longer reopen the delivery balance; replacements are
-- tracked separately on the GRN-rejection return.
WITH delivered AS (
  SELECT gi."poItemId" AS po_item_id, SUM(gi."receivedQty") AS qty
  FROM "GoodsReceiptItem" gi
  JOIN "GoodsReceipt" g ON g.id = gi."grnId"
  WHERE gi."poItemId" IS NOT NULL AND g.status IN ('COMPLETED', 'REJECTED') AND gi."receiptType" = 'ORDER'
  GROUP BY gi."poItemId"
)
UPDATE "ProcurementOrderItem" p
SET "receivedQty" = LEAST(p.quantity, COALESCE((SELECT d.qty FROM delivered d WHERE d.po_item_id = p.id), 0)),
    "pendingQty"  = CASE WHEN po."shortClosedAt" IS NOT NULL THEN 0
                         ELSE GREATEST(0, p.quantity - COALESCE((SELECT d.qty FROM delivered d WHERE d.po_item_id = p.id), 0)) END
FROM "ProcurementOrder" po
WHERE po.id = p."poId";

-- ── Backfill 3: PO receipt status from the recomputed counters ──────────────
UPDATE "ProcurementOrder" po
SET status = 'RECEIVED', received = true
WHERE po.status IN ('PENDING_APPROVAL', 'APPROVED', 'ORDERED', 'SENT', 'PARTIALLY_RECEIVED')
  AND po."shortClosedAt" IS NULL
  AND EXISTS (SELECT 1 FROM "ProcurementOrderItem" p WHERE p."poId" = po.id)
  AND NOT EXISTS (SELECT 1 FROM "ProcurementOrderItem" p WHERE p."poId" = po.id AND p."pendingQty" > 0.0001);

UPDATE "ProcurementOrder" po
SET status = 'PARTIALLY_RECEIVED'
WHERE po.status IN ('PENDING_APPROVAL', 'APPROVED', 'ORDERED', 'SENT')
  AND po."shortClosedAt" IS NULL
  AND EXISTS (SELECT 1 FROM "ProcurementOrderItem" p WHERE p."poId" = po.id AND p."receivedQty" > 0.0001);
