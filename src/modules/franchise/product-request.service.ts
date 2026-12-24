import prisma from '../../lib/prisma';
import { AppError } from '../../middleware/error.middleware';
import { FranchiseOrderService } from './franchise-order.service';
import SocketService from '../../lib/socket';
import { franchisePaymentsToConfirm } from './franchise-payment-notice';

interface RequestLine {
  productId: string;
  productName: string;
  unit: string;
  requestedQuantity: number;
  approvedQuantity?: number;
  itemStatus?: string;
  adminNote?: string;
}

/** The stage the request screen shows for the order a request became. */
const STAGE: Record<string, string> = { PENDING: 'APPROVED', APPROVED: 'PROCESSING', IN_PRODUCTION: 'PROCESSING', DISPATCHED: 'DISPATCHED', DELIVERED: 'DELIVERED', CANCELLED: 'CANCELLED' };

const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);

/**
 * A branch's stock request to HQ. Approving it places a real franchise order,
 * so price, stock, billing, dispatch and receipt all go through that order.
 */
export class ProductRequestService {
  private static async present(rows: any[]) {
    const orderIds = rows.map(r => r.details?.orderId).filter(Boolean);
    const orders = orderIds.length ? await prisma.franchiseOrder.findMany({ where: { id: { in: orderIds } }, select: { id: true, orderNumber: true, status: true } }) : [];
    const byId = new Map(orders.map(o => [o.id, o]));
    return rows.map(row => {
      const details = row.details || {};
      const order = byId.get(details.orderId);
      return {
        ...row,
        status: order ? STAGE[order.status] : row.status,
        requestNumber: `FPR-${row.createdAt.getFullYear()}-${row.id.slice(0, 4).toUpperCase()}`,
        products: details.products || [],
        requestNotes: details.requestNotes ?? null,
        requiredByDate: details.requiredByDate ?? null,
        rejectionReason: row.status === 'REJECTED' ? row.adminResponse : null,
        orderId: order?.id ?? null,
        orderNumber: order?.orderNumber ?? null,
      };
    });
  }

  /** Presents a changed request and tells HQ and its branch. A failed message never fails the save. */
  private static async announce(step: 'created' | 'approved' | 'rejected' | 'cancelled', row: any) {
    const [request] = await this.present([row]);
    try {
      const { id, franchiseId, requestNumber, status, products, rejectionReason, franchise } = request;
      SocketService.notify(`product-request:${step}`, franchiseId, { id, franchiseId, requestNumber, status, products, rejectionReason, franchise: { id: franchiseId, name: franchise?.name } });
    } catch (error) {
      console.error(`[Socket] Failed to emit product-request:${step}`, error);
    }
    return request;
  }

  /** What waits for HQ: open requests, product orders to approve, and branch payments to confirm. */
  static async waitingForHq() {
    const requestWhere = { requestType: 'PRODUCT_REQUEST', status: 'PENDING' };
    const newest = { orderBy: { createdAt: 'desc' as const }, take: 5 };
    const [requests, orders, requestRows, orderRows, payments] = await Promise.all([
      prisma.franchiseRequest.count({ where: requestWhere }),
      prisma.franchiseOrder.count({ where: { status: 'PENDING' } }),
      prisma.franchiseRequest.findMany({ where: requestWhere, include: { franchise: { select: { name: true } } }, ...newest }),
      prisma.franchiseOrder.findMany({ where: { status: 'PENDING' }, include: { franchise: { select: { name: true } }, items: { include: { product: { select: { name: true } } } } }, ...newest }),
      franchisePaymentsToConfirm(),
    ]);
    const latest = [
      ...(await this.present(requestRows)).map(r => ({ kind: 'REQUEST', id: r.id, number: r.requestNumber, franchise: r.franchise.name, createdAt: r.createdAt, items: r.products.map((p: RequestLine) => ({ name: p.productName, quantity: p.requestedQuantity })) })),
      ...orderRows.map(o => ({ kind: 'ORDER', id: o.id, number: o.orderNumber, franchise: o.franchise.name, createdAt: o.createdAt, items: o.items.map(i => ({ name: i.product.name, quantity: i.quantity })) })),
      ...payments.slice(0, 5).map(p => ({ kind: 'PAYMENT', ...p, items: [] })),
    ].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, 5);
    return { requests, orders, payments: payments.length, latest };
  }

  static async list(where: any) {
    const rows = await prisma.franchiseRequest.findMany({ where: { ...where, requestType: 'PRODUCT_REQUEST' }, include: { franchise: true }, orderBy: { createdAt: 'desc' } });
    return this.present(rows);
  }

  static async create(franchiseId: string, body: any) {
    const sent = Array.isArray(body?.products) ? body.products : body?.items;
    if (!Array.isArray(sent) || !sent.length) throw new AppError('At least one item is required', 400);
    const products: RequestLine[] = [];
    for (const line of sent) {
      const requestedQuantity = Number(line?.requestedQuantity ?? line?.quantity);
      if (!Number.isInteger(requestedQuantity) || requestedQuantity <= 0) throw new AppError(`Quantity of ${line?.productName || 'every item'} must be a whole number above zero`, 400);
      // The stock screen may send the inventory item instead of the product.
      const id = String(line.productId || '');
      const item = await prisma.inventoryItem.findUnique({ where: { id }, select: { sku: true } });
      const product = await prisma.product.findFirst({ where: { isActive: true, OR: [{ id }, ...(item?.sku ? [{ sku: item.sku }] : [])] }, select: { id: true, name: true } });
      if (!product) throw new AppError(`${line.productName || 'This item'} is not a product HQ supplies`, 400);
      if (products.some(p => p.productId === product.id)) throw new AppError(`${product.name} is listed twice`, 400);
      products.push({ productId: product.id, productName: product.name, unit: line.unit || 'PC', requestedQuantity });
    }
    const requiredByDate = text(body.requiredByDate ?? body.requiredDate);
    if (requiredByDate && Number.isNaN(Date.parse(requiredByDate))) throw new AppError('Required date is not valid', 400);
    const row = await prisma.franchiseRequest.create({
      data: { franchiseId, requestType: 'PRODUCT_REQUEST', status: 'PENDING', details: { products, requestNotes: text(body.requestNotes ?? body.notes), requiredByDate } as any },
      include: { franchise: true },
    });
    return this.announce('created', row);
  }

  private static async load(id: string) {
    const row = await prisma.franchiseRequest.findFirst({ where: { id, requestType: 'PRODUCT_REQUEST' }, include: { franchise: true } });
    if (!row) throw new AppError('Request not found', 404);
    return row;
  }

  /** Moves a PENDING request on, so that two people cannot both act on it. */
  private static async claim(id: string, data: any) {
    const { count } = await prisma.franchiseRequest.updateMany({ where: { id, status: 'PENDING' }, data });
    if (!count) throw new AppError('This request has already been handled', 409);
  }

  static async approve(id: string, body: any, userId: string) {
    const row = await this.load(id);
    const details = row.details as any;
    const products = (details?.products || []).map((line: RequestLine) => {
      const decided = (body?.items || []).find((i: any) => i.productId === line.productId);
      const approvedQuantity = Number(decided?.approvedQuantity ?? line.requestedQuantity);
      if (!Number.isInteger(approvedQuantity) || approvedQuantity < 0) throw new AppError(`Approved quantity of ${line.productName} must be a whole number`, 400);
      return { ...line, approvedQuantity, adminNote: text(decided?.adminNote) ?? undefined, itemStatus: approvedQuantity === 0 ? 'REJECTED' : approvedQuantity < line.requestedQuantity ? 'PARTIALLY_APPROVED' : 'APPROVED' };
    });
    const items = products.filter((p: any) => p.approvedQuantity > 0).map((p: any) => ({ productId: p.productId, quantity: p.approvedQuantity }));
    if (!items.length) throw new AppError('Approve at least one item, or reject the request', 400);

    await this.claim(id, { status: 'APPROVED', adminResponse: text(body?.adminResponse), managedById: userId });
    try {
      const order = await FranchiseOrderService.createOrder({
        franchiseId: row.franchiseId, items, orderType: 'REQUEST',
        expectedDispatchDate: details.requiredByDate || undefined,
        notes: ['From stock request', details.requestNotes].filter(Boolean).join(': '),
        idempotencyKey: `product-request-${id}`, userId: 'product-request',
      });
      const saved = await prisma.franchiseRequest.update({ where: { id }, data: { details: { ...details, products, orderId: order.id } }, include: { franchise: true } });
      return await this.announce('approved', saved);
    } catch (error: any) {
      await prisma.franchiseRequest.update({ where: { id }, data: { status: 'PENDING', adminResponse: null, managedById: null } });
      throw error instanceof AppError ? error : new AppError(error.message, 400);
    }
  }

  static async reject(id: string, reason: unknown, userId: string) {
    await this.load(id);
    if (!text(reason)) throw new AppError('Give a reason for rejecting the request', 400);
    await this.claim(id, { status: 'REJECTED', adminResponse: text(reason), managedById: userId });
    return this.announce('rejected', await this.load(id));
  }

  static async cancel(id: string, franchiseId: string | null, reason: unknown) {
    const row = await this.load(id);
    if (franchiseId && row.franchiseId !== franchiseId) throw new AppError('Request not found', 404);
    await this.claim(id, { status: 'CANCELLED', adminResponse: text(reason) });
    return this.announce('cancelled', await this.load(id));
  }

  /** The generic update the screens fall back to: only a decision is possible here. */
  static async update(id: string, body: any, userId: string) {
    if (body?.status === 'APPROVED') return this.approve(id, body, userId);
    if (body?.status === 'REJECTED') return this.reject(id, body.rejectionReason ?? body.adminResponse, userId);
    const [request] = await this.present([await this.load(id)]);
    throw new AppError(request.orderNumber ? `Continue on franchise order ${request.orderNumber}: dispatch and receipt are done there` : 'A request can only be approved or rejected', 409);
  }
}
