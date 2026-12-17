import prisma from '../../lib/prisma';
import { AppError } from '../../middleware/error.middleware';
import { branchIdOf, branchMaterial, VendorScope } from '../procurement/purchase-scope';

export class PurchaseRequestService {
  static async getRequests(filters: { status?: string; search?: string; department?: string }, scope: VendorScope = {}) {
    const where: any = { ...scope };
    if (filters.status) where.status = filters.status;
    if (filters.department) where.department = filters.department;
    if (filters.search) {
      where.OR = [
        { prNumber: { contains: filters.search, mode: 'insensitive' } },
        { notes: { contains: filters.search, mode: 'insensitive' } }
      ];
    }

    return prisma.purchaseRequest.findMany({
      where,
      include: { franchise: { select: { id: true, name: true } }, items: { include: { inventoryItem: true } } },
      orderBy: { createdAt: 'desc' }
    });
  }

  static async getRequestById(id: string) {
    return prisma.purchaseRequest.findUnique({
      where: { id },
      include: { items: { include: { inventoryItem: true } } }
    });
  }

  static async createRequest(data: {
    department?: string;
    requestedBy?: string;
    notes?: string;
    /** Branch raising it; empty = HQ. */
    franchiseId?: string | null;
    items: Array<{ inventoryItemId: string; quantity: number; unit?: string; notes?: string }>;
  }) {
    if (!Array.isArray(data.items) || !data.items.length) throw new AppError('Add at least one material.', 400);
    const branchId = await branchIdOf(data.franchiseId);
    const items: typeof data.items = [];
    for (const line of data.items) {
      const item = await prisma.inventoryItem.findUnique({ where: { id: line.inventoryItemId } });
      if (!item) throw new AppError('A material on this request is no longer in inventory.', 400);
      if (!branchId && await branchIdOf(item.franchiseId)) throw new AppError(`"${item.name}" belongs to a branch.`, 400);
      items.push({ ...line, inventoryItemId: branchId ? (await branchMaterial(prisma, branchId, item)).id : item.id });
    }

    const prefix = `PR-${new Date().getFullYear()}-`;
    const last = await prisma.purchaseRequest.findFirst({ where: { prNumber: { startsWith: prefix } }, orderBy: { prNumber: 'desc' }, select: { prNumber: true } });
    const prNumber = `${prefix}${((parseInt(last?.prNumber.slice(prefix.length) || '0', 10) || 0) + 1).toString().padStart(4, '0')}`;

    return prisma.purchaseRequest.create({
      data: {
        prNumber,
        franchiseId: branchId,
        department: data.department,
        requestedBy: data.requestedBy,
        notes: data.notes,
        status: 'PENDING_APPROVAL',
        items: {
          create: items.map(item => ({
            inventoryItemId: item.inventoryItemId,
            quantity: item.quantity,
            unit: item.unit,
            notes: item.notes
          }))
        }
      },
      include: { items: true }
    });
  }

  static async updateStatus(id: string, status: string, approvedBy?: string) {
    const pr = await prisma.purchaseRequest.findUnique({ where: { id } });
    if (!pr) throw new Error('Purchase Request not found');

    const updateData: any = { status };
    if (status === 'APPROVED') updateData.approvedBy = approvedBy;

    return prisma.purchaseRequest.update({
      where: { id },
      data: updateData,
      include: { items: true }
    });
  }

  static async deleteRequest(id: string) {
    const pr = await prisma.purchaseRequest.findUnique({ where: { id } });
    if (!pr) throw new Error('Purchase Request not found');
    if (pr.status !== 'DRAFT' && pr.status !== 'PENDING_APPROVAL') {
      throw new Error(`Cannot delete PR with status ${pr.status}`);
    }

    await prisma.purchaseRequestItem.deleteMany({ where: { purchaseRequestId: id } });
    return prisma.purchaseRequest.delete({ where: { id } });
  }
}
