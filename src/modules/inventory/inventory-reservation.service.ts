import { Prisma, PrismaClient } from '@prisma/client';
import { expiryCutoff } from './lot-eligibility';

export class InventoryReservationService {

  /** Quantity of an item held by active reservations. */
  static async heldQty(tx: any, inventoryItemId: string): Promise<number> {
    const held = await tx.inventoryReservationAllocation.aggregate({
      where: { inventoryItemId, reservation: { status: 'ACTIVE' } },
      _sum: { reservedQty: true, consumedQty: true, releasedQty: true }
    });
    return Math.max(0, (held._sum.reservedQty || 0) - (held._sum.consumedQty || 0) - (held._sum.releasedQty || 0));
  }

  /**
   * Creates an inventory reservation for a franchise order (its id) or an online order, locking the specific FIFO layers.
   */
  static async reserveStock(
    tx: any,
    heldFor: string | { onlineOrderId: string },
    // batchId: take this exact lot, not the oldest one.
    items: { productId: string, inventoryItemId: string, quantity: number, batchId?: string }[],
    warehouseId?: string
  ) {
    // 1. Create the reservation header
    const reservation = await tx.inventoryReservation.create({
      data: {
        ...(typeof heldFor === 'string' ? { franchiseOrderId: heldFor } : heldFor),
        status: 'ACTIVE',
      }
    });

    // 2. Allocate FIFO layers for each item
    for (const item of items) {
      if (item.quantity <= 0) continue;

      let remaining = item.quantity;
      const warehouseFilter = warehouseId
        ? Prisma.sql`AND ("warehouseId" = ${warehouseId} OR "warehouseId" IS NULL)`
        : Prisma.sql``;
      const lotFilter = item.batchId ? Prisma.sql`AND id = ${item.batchId}` : Prisma.sql``;

      // Lock eligible batches and calculate available quantity dynamically.
      // We lock the InventoryBatch row so concurrent reservations on the same batch serialize.
      const batches: Array<{
        id: string;
        currentQty: number;
        reservedQty: number;
        unitCost: number;
      }> = await tx.$queryRaw(Prisma.sql`
        SELECT 
          id, 
          "currentQty", 
          "unitCost",
          (
            SELECT COALESCE(SUM("reservedQty" - "consumedQty" - "releasedQty"), 0) 
            FROM "InventoryReservationAllocation" 
            WHERE "inventoryBatchId" = "InventoryBatch".id
          ) AS "reservedQty"
        FROM "InventoryBatch"
        WHERE "inventoryItemId" = ${item.inventoryItemId}
          AND status = 'APPROVED'
          AND NOT EXISTS (
            SELECT 1 FROM "BatchRecall" br
            WHERE br."productBatchId" = "InventoryBatch"."productBatchId"
              AND br.status IN ('IN_PROGRESS', 'COMPLETED')
          )
          AND ("expDate" IS NULL OR "expDate" >= ${expiryCutoff()})
          ${warehouseFilter}
          ${lotFilter}
        ORDER BY "mfgDate" ASC, "createdAt" ASC
        FOR UPDATE
      `);

      for (const batch of batches) {
        if (remaining <= 0) break;
        
        // Convert to Number as Postgres SUM may return string
        const reserved = Number(batch.reservedQty) || 0;
        const availableQty = batch.currentQty - reserved;
        if (availableQty <= 0) continue;

        const allocateQty = Math.min(availableQty, remaining);
        
        await tx.inventoryReservationAllocation.create({
          data: {
            reservationId: reservation.id,
            inventoryBatchId: batch.id,
            inventoryItemId: item.inventoryItemId,
            reservedQty: allocateQty,
          }
        });

        remaining -= allocateQty;
      }

      if (remaining > 0.0001 && !item.batchId) {
        // Check if the item has unbatched stock in InventoryItem (e.g. from Opening Stock / initial balance)
        const invItem = await tx.inventoryItem.findUnique({
          where: { id: item.inventoryItemId }
        });

        if (invItem && invItem.currentStock > 0) {
          const totalBatchQtyResult: Array<{ total: number }> = await tx.$queryRaw(Prisma.sql`
            SELECT COALESCE(SUM("currentQty"), 0) AS total
            FROM "InventoryBatch"
            WHERE "inventoryItemId" = ${item.inventoryItemId}
              AND status = 'APPROVED'
              ${warehouseFilter}
          `);
          const totalBatchQty = Number(totalBatchQtyResult[0]?.total) || 0;
          const unbatchedQty = Math.max(0, invItem.currentStock - totalBatchQty);

          if (unbatchedQty > 0.0001) {
            // Find a warehouse if available from last movement or default
            const lastMovement = await tx.stockMovement.findFirst({
              where: { itemId: item.inventoryItemId, warehouseId: { not: null } },
              orderBy: { createdAt: 'desc' }
            });

            let targetWarehouseId = lastMovement?.warehouseId || warehouseId || null;
            if (!targetWarehouseId) {
              const defaultWh = await tx.warehouse.findFirst({
                orderBy: { createdAt: 'asc' }
              });
              targetWarehouseId = defaultWh?.id || null;
            }

            const newBatch = await tx.inventoryBatch.create({
              data: {
                inventoryItemId: item.inventoryItemId,
                batchNumber: `LOT-OPENING-${Date.now()}`,
                initialQty: unbatchedQty,
                currentQty: unbatchedQty,
                unitCost: invItem.costPrice || 0,
                warehouseId: targetWarehouseId,
                status: 'APPROVED',
              }
            });

            const allocateQty = Math.min(unbatchedQty, remaining);
            await tx.inventoryReservationAllocation.create({
              data: {
                reservationId: reservation.id,
                inventoryBatchId: newBatch.id,
                inventoryItemId: item.inventoryItemId,
                reservedQty: allocateQty,
              }
            });

            remaining -= allocateQty;
          }
        }
      }

      if (remaining > 0.0001) {
        throw new Error(`Insufficient available stock to reserve ${item.quantity} units for item ${item.inventoryItemId}. Shortfall: ${remaining}`);
      }
    }

    return reservation;
  }

  /**
   * Consumes a reservation (e.g. upon dispatch), deducting the exact physical stock 
   * from the allocated InventoryBatch records.
   */
  static async consumeReservation(
    tx: any,
    franchiseOrderId: string
  ) {
    await tx.$queryRaw`SELECT id FROM "InventoryReservation" WHERE "franchiseOrderId" = ${franchiseOrderId} FOR UPDATE`;
    const reservation = await tx.inventoryReservation.findUnique({
      where: { franchiseOrderId },
      include: { allocations: { include: { inventoryBatch: true } } }
    });

    if (!reservation || reservation.status !== 'ACTIVE') {
      throw new Error('No active reservation found for this order.');
    }

    // Group consumed allocations by inventoryItemId
    const resultByItem = new Map<string, {
      consumedFromBatches: number;
      consumptions: any[]; // FifoConsumption[]
      totalCost: number;
    }>();

    // Process each allocation
    for (const alloc of reservation.allocations) {
      const activeQty = alloc.reservedQty - alloc.consumedQty - alloc.releasedQty;
      if (activeQty <= 0) continue;

      if (alloc.inventoryBatch.productBatchId) {
        const recall = await tx.batchRecall.findUnique({
          where: { productBatchId: alloc.inventoryBatch.productBatchId }
        });
        if (recall && ['IN_PROGRESS', 'COMPLETED'].includes(recall.status)) {
          throw new Error(`Cannot dispatch order: Reserved batch ${alloc.inventoryBatch.batchNumber} has been recalled.`);
        }
      }

      // Deduct physical stock from the batch. Another sale may have used the
      // lot since it was reserved: refuse instead of taking the lot below zero.
      const taken = await tx.inventoryBatch.updateMany({
        where: { id: alloc.inventoryBatchId, currentQty: { gte: activeQty - 0.0001 } },
        data: {
          currentQty: { decrement: activeQty }
        }
      });
      if (taken.count !== 1) {
        throw new Error(`Cannot dispatch order: lot ${alloc.inventoryBatch.batchNumber} no longer has the ${activeQty} reserved for it.`);
      }

      // Mark allocation as consumed
      await tx.inventoryReservationAllocation.update({
        where: { id: alloc.id },
        data: {
          consumedQty: { increment: activeQty }
        }
      });
      
      const batchCost = alloc.inventoryBatch.unitCost || 0;

      if (!resultByItem.has(alloc.inventoryItemId)) {
        resultByItem.set(alloc.inventoryItemId, { consumedFromBatches: 0, consumptions: [], totalCost: 0 });
      }
      
      const itemGroup = resultByItem.get(alloc.inventoryItemId)!;
      itemGroup.consumedFromBatches += activeQty;
      itemGroup.totalCost += activeQty * batchCost;
      itemGroup.consumptions.push({
        batchId: alloc.inventoryBatchId,
        billNumber: alloc.inventoryBatch.billNumber || alloc.inventoryBatch.batchNumber,
        qty: activeQty,
        unitCost: batchCost
      });
    }

    await tx.inventoryReservation.update({
      where: { id: reservation.id },
      data: { status: 'CONSUMED' }
    });
    
    // Format into FifoConsumptionResult
    const finalResult = new Map<string, any>(); // Map<string, FifoConsumptionResult>
    for (const [itemId, group] of resultByItem.entries()) {
      finalResult.set(itemId, {
        consumedFromBatches: group.consumedFromBatches,
        blockedQtyAvailable: 0, // Not applicable here
        consumptions: group.consumptions,
        unitCost: group.consumedFromBatches > 0 ? group.totalCost / group.consumedFromBatches : 0
      });
    }

    return finalResult;
  }

  /**
   * Releases a reservation (e.g. upon cancellation).
   */
  static async releaseReservation(
    tx: any,
    franchiseOrderId: string
  ) {
    const reservation = await tx.inventoryReservation.findUnique({
      where: { franchiseOrderId },
      include: { allocations: true }
    });

    if (!reservation) return; // Nothing to release
    if (reservation.status !== 'ACTIVE') return; 

    for (const alloc of reservation.allocations) {
      const activeQty = alloc.reservedQty - alloc.consumedQty - alloc.releasedQty;
      if (activeQty <= 0) continue;

      await tx.inventoryReservationAllocation.update({
        where: { id: alloc.id },
        data: {
          releasedQty: { increment: activeQty }
        }
      });
    }

    await tx.inventoryReservation.update({
      where: { id: reservation.id },
      data: { 
        status: 'RELEASED',
        releasedAt: new Date()
      }
    });
  }
}
