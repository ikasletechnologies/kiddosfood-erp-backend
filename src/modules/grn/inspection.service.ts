import prisma from '../../lib/prisma';

export class InspectionService {
  static async getPendingInspections() {
    return prisma.goodsReceiptItem.findMany({
      where: {
        qcStatus: 'PENDING',
        grn: { status: 'COMPLETED' }
      },
      include: {
        grn: { include: { procurementOrder: { include: { vendor: true } } } },
        inventoryItem: true
      }
    });
  }
}
