import prisma from '../../lib/prisma';
import { LogisticsService as Transfers } from '../logistics/logistics.service';
import { TokenPayload } from '../../lib/jwt.util';
import { StockTransferStatus } from '@prisma/client';

export class LogisticsService {
  /**
   * Create a new stock transfer request between two branches
   */
  static async createTransfer(data: {
    fromBranchId: string;
    toBranchId: string;
    items: { inventoryItemId: string; quantity: number }[];
    initiatedBy: string;
  }) {
    // Validate that all items being transferred are FINISHED_GOOD
    const itemIds = data.items.map(item => item.inventoryItemId);
    const dbItems = await prisma.inventoryItem.findMany({ where: { id: { in: itemIds } } });
    if (dbItems.some(i => i.category !== 'FINISHED_GOOD')) {
      throw new Error("Only finished goods can be transferred to branches.");
    }

    return prisma.stockTransfer.create({
      data: {
        fromBranchId: data.fromBranchId,
        toBranchId: data.toBranchId,
        initiatedBy: data.initiatedBy,
        items: {
          create: data.items.map(item => ({
            inventoryItemId: item.inventoryItemId,
            quantity: item.quantity
          }))
        }
      },
      include: { items: true }
    });
  }

  /**
   * Update transfer status and handle inventory impacts
   */
  static async updateTransferStatus(id: string, status: StockTransferStatus, actor: TokenPayload, received?: Record<string, number>) {
    if (status === 'SHIPPED') return Transfers.dispatchTransfer(id, actor);
    if (status === 'COMPLETED') return Transfers.completeTransfer(id, actor, received);
    if (status !== 'CANCELLED') throw new Error('Unsupported transfer status');
    return prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "StockTransfer" WHERE id = ${id} FOR UPDATE`;
      const transfer = await tx.stockTransfer.findUniqueOrThrow({ where: { id } });
      if (actor.role !== 'SUPER_ADMIN' && transfer.fromBranchId !== actor.franchiseId) throw new Error('Sender only');
      if (!['PENDING', 'APPROVED'].includes(transfer.status)) {
        throw new Error('Only undispatched transfers can be cancelled');
      }
      return tx.stockTransfer.update({ where: { id }, data: { status, approvedBy: actor.userId } });
    });
  }

  /**
   * Convert a Stock Request into a Fulfilling Transfer
   */
  static async fulfillRequest(requestId: string, fromBranchId: string, userId: string) {
    const request = await prisma.stockRequest.findUnique({
      where: { id: requestId },
      include: { items: true }
    });

    if (!request) throw new Error('Stock Request not found');

    const transfer = await this.createTransfer({
      fromBranchId,
      toBranchId: request.franchiseId,
      items: request.items.map(i => ({
        inventoryItemId: i.inventoryItemId,
        quantity: i.requestedQty
      })),
      initiatedBy: userId
    });

    await prisma.stockRequest.update({
      where: { id: requestId },
      data: { status: 'COMPLETED', approvedBy: userId, approvedAt: new Date() }
    });

    return transfer;
  }
}
