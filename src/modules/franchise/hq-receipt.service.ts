import prisma from '../../lib/prisma';

/**
 * The branch's paper for goods HQ sent it: a purchase order copy and a goods
 * receipt copy of every delivery it confirmed. Read only. The franchise order
 * (or HQ challan) already moved the stock and the balance, so a real purchase
 * order or GRN for the same goods would count both twice.
 */
export class HqReceiptService {
  static async list(q: { franchiseId?: string; search?: string; page?: unknown; pageSize?: unknown }) {
    const pageSize = Math.min(100, Math.max(1, Number(q.pageSize) || 25));
    const page = Math.max(1, Math.floor(Number(q.page) || 1));
    const branch = q.franchiseId || undefined;
    const contains = String(q.search || '').trim();
    const like = { contains, mode: 'insensitive' as const };

    const [orders, closed] = await Promise.all([
      prisma.franchiseOrder.findMany({
        where: {
          franchiseId: branch,
          status: 'DELIVERED',
          ...(contains ? { OR: [{ orderNumber: like }, { items: { some: { product: { name: like } } } }] } : {}),
        },
        select: { id: true, updatedAt: true },
      }),
      prisma.deliveryChallan.findMany({
        where: {
          franchiseId: q.franchiseId || { not: null },
          status: 'CLOSED',
          ...(contains ? { OR: [{ challanNumber: like }, { items: { some: { productName: like } } }] } : {}),
        },
        select: { id: true, updatedAt: true, deliveredAt: true },
      }),
    ]);
    // A challan of a franchise order moved nothing itself: the order is the receipt.
    const moved = new Set((await prisma.stockMovement.findMany({
      where: { referenceType: { in: ['DELIVERY_CHALLAN', 'INVOICE_FULFILMENT'] }, referenceId: { in: closed.map(c => c.id) }, quantity: { lt: 0 } },
      distinct: ['referenceId'], select: { referenceId: true },
    })).map(m => m.referenceId));
    // An order keeps changing after delivery (payments), so its receipt time is the one in the audit log.
    const confirmed = new Map<string, { at: Date; by: string | null }>();
    for (const log of await prisma.auditLog.findMany({
      where: { module: 'FRANCHISE_ORDER', action: 'STATUS_DELIVERED', recordId: { in: orders.map(o => o.id) } },
      orderBy: { timestamp: 'asc' }, select: { recordId: true, timestamp: true, performedBy: true },
    })) if (!confirmed.has(log.recordId!)) confirmed.set(log.recordId!, { at: log.timestamp, by: log.performedBy });

    const all = [
      ...orders.map(o => ({ id: o.id, order: true, at: confirmed.get(o.id)?.at || o.updatedAt })),
      ...closed.filter(c => moved.has(c.id)).map(c => ({ id: c.id, order: false, at: c.deliveredAt || c.updatedAt })),
    ].sort((a, b) => b.at.getTime() - a.at.getTime() || a.id.localeCompare(b.id));
    const rows = all.slice((page - 1) * pageSize, page * pageSize);
    const ids = (order: boolean) => rows.filter(r => r.order === order).map(r => r.id);

    const [orderRows, challanRows] = await Promise.all([
      prisma.franchiseOrder.findMany({ where: { id: { in: ids(true) } }, include: { items: { include: { product: { select: { name: true, sku: true } } } } } }),
      prisma.deliveryChallan.findMany({ where: { id: { in: ids(false) } }, include: { items: true } }),
    ]);
    const [branches, users, invoices, products, hq] = await Promise.all([
      prisma.franchise.findMany({
        where: { id: { in: [...orderRows, ...challanRows].map(r => r.franchiseId!) } },
        select: { id: true, name: true, address: true, location: true, pincode: true, contactNum: true, gstNumber: true },
      }),
      prisma.user.findMany({ where: { id: { in: [...confirmed.values()].flatMap(c => c.by || []) } }, select: { id: true, fullName: true } }),
      prisma.order.findMany({
        where: {
          status: { not: 'CANCELLED' },
          OR: [{ sourceQuotationId: { in: orderRows.map(o => o.id) } }, { id: { in: challanRows.flatMap(c => c.sourceInvoiceId || []) } }],
        },
        select: { id: true, invoiceNum: true, sourceQuotationId: true },
      }),
      prisma.product.findMany({ where: { id: { in: challanRows.flatMap(c => c.items.flatMap(i => i.productId || [])) } }, select: { id: true, sku: true } }),
      prisma.franchise.findFirst({ where: { isHQ: true }, select: { name: true } }),
    ]);

    const items = rows.flatMap(r => {
      if (r.order) {
        const o = orderRows.find(x => x.id === r.id);
        if (!o) return [];
        return [{
          id: o.id, receiptNumber: `GRN-${o.orderNumber}`, purchaseOrderNumber: o.orderNumber as string | null, challanNumber: null as string | null,
          invoiceNum: invoices.find(i => i.sourceQuotationId === o.id)?.invoiceNum || null,
          orderedAt: o.createdAt as Date | null, dispatchedAt: o.actualDispatchDate, receivedAt: r.at,
          receivedBy: users.find(u => u.id === confirmed.get(o.id)?.by)?.fullName || null,
          from: hq?.name || 'Head Office', branch: branches.find(b => b.id === o.franchiseId) || null,
          subTotal: o.subtotal, taxAmount: o.taxAmount, deliveryCharges: o.deliveryCharges, totalAmount: o.totalAmount,
          items: o.items.map(i => ({ name: i.product.name, sku: i.product.sku, unit: null as string | null, quantity: i.quantity, rate: i.unitPrice, amount: i.quantity * i.unitPrice })),
        }];
      }
      const c = challanRows.find(x => x.id === r.id);
      if (!c) return [];
      return [{
        id: c.id, receiptNumber: `GRN-${c.challanNumber}`, purchaseOrderNumber: null, challanNumber: c.challanNumber,
        invoiceNum: invoices.find(i => i.id === c.sourceInvoiceId)?.invoiceNum || null,
        orderedAt: null, dispatchedAt: c.challanDate, receivedAt: r.at, receivedBy: c.receivedBy,
        from: hq?.name || 'Head Office', branch: branches.find(b => b.id === c.franchiseId) || null,
        subTotal: c.subTotal, taxAmount: c.taxAmount, deliveryCharges: 0, totalAmount: c.totalAmount,
        items: c.items.map(i => ({ name: i.productName, sku: products.find(p => p.id === i.productId)?.sku || null, unit: i.unit === 'NONE' ? null : i.unit, quantity: i.quantity, rate: i.rate, amount: i.quantity * i.rate })),
      }];
    });
    return { items, total: all.length, page, pageSize };
  }
}
