import { operationKind } from '../finance/operation-accounts';
import prisma from '../../lib/prisma';
import { AppError } from '../../middleware/error.middleware';
import { writeAuditLog } from '../../lib/audit-log';
import SocketService from '../../lib/socket';
import { FranchiseService } from '../franchise/franchise.service';
import { FinanceService } from '../finance/finance.service';
import { InventoryService } from '../inventory/inventory.service';
import { InventoryReservationService } from '../inventory/inventory-reservation.service';
import { callStore, storeConfigured, StoreError } from './store-link';
import { freeOnlineOrderStock, onlineInvoiceLines } from './online-order-billing';

/** The store's own name for each ERP status. */
const STORE_STATUS: Record<string, string> = { NEW: 'CONFIRMED', PACKED: 'PROCESSING', SHIPPED: 'SHIPPED', DELIVERED: 'DELIVERED', CANCELLED: 'CANCELLED' };
const RECALLED = ['IN_PROGRESS', 'COMPLETED'];
type Actor = { userId?: string; role?: string; franchiseId?: string | null; fullName?: string; email?: string } | undefined;

const bad = (message: string) => new AppError(message, 400);
const text = (value: unknown, max = 300) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null);
const money = (value: unknown, label: string) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw bad(`Invalid ${label}.`);
  return Math.round(n * 100) / 100;
};

const sentStock = new Map<string, number>();
/** unlinked: website products whose SKU is missing or not in the ERP. */
let lastStockSync: { at: string; unlinked: string[] } | null = null;

/** HQ keeps its stock without a branch id, and some older rows under HQ's own id. */
async function hqStock(tx: any) {
  const hq = await FranchiseService.getHqFranchiseOrNull(tx);
  if (!hq) throw new AppError('Set up the HQ branch before connecting the online store.', 409);
  return { hq, where: { OR: [{ franchiseId: null }, { franchiseId: hq.id }], category: 'FINISHED_GOOD' as const, isActive: true } };
}

/** What can still be sold: good, unexpired lots plus stock never kept in lots, less what orders already hold. */
export async function sellableQty(tx: any, item: { id: string; currentStock: number }): Promise<number> {
  const all = await tx.inventoryBatch.findMany({
    where: { inventoryItemId: item.id, currentQty: { gt: 0 } },
    select: { id: true, currentQty: true, productBatch: { select: { recall: { select: { status: true } } } } },
  });
  const good = new Set((await InventoryService.getSellableBatches(tx, item.id)).map((l: any) => l.id));
  const usable = all.filter((l: any) => good.has(l.id) && !RECALLED.includes(l.productBatch?.recall?.status));
  const held = await InventoryService.reservedQtyByLot(tx, usable.map((l: any) => l.id));
  const inLots = usable.reduce((s: number, l: any) => s + Math.max(0, l.currentQty - (held.get(l.id) || 0)), 0);
  const loose = Math.max(0, item.currentStock - all.reduce((s: number, l: any) => s + l.currentQty, 0));
  return Math.max(0, Math.min(item.currentStock, inLots + loose));
}

/** Matches the order's SKUs to ERP products and holds their stock. Returns what stops it, or null. */
async function holdStock(tx: any, orderId: string): Promise<string | null> {
  await freeOnlineOrderStock(tx, orderId);
  const { where } = await hqStock(tx);
  const lines = await tx.onlineOrderItem.findMany({ where: { onlineOrderId: orderId }, orderBy: { id: 'asc' } });
  const problems: string[] = [];
  const wanted = new Map<string, { productId: string; quantity: number; name: string }>();
  for (const line of lines) {
    const product = line.sku ? await tx.product.findUnique({ where: { sku: line.sku } }) : null;
    const item = product ? await tx.inventoryItem.findFirst({ where: { sku: product.sku, ...where }, orderBy: { currentStock: 'desc' } }) : null;
    if ((product?.id ?? null) !== line.productId) await tx.onlineOrderItem.update({ where: { id: line.id }, data: { productId: product?.id ?? null } });
    if (!line.sku) problems.push(`"${line.name}" has no SKU on the website`);
    else if (!item) problems.push(`No HQ stock item with SKU ${line.sku} ("${line.name}")`);
    else wanted.set(item.id, { productId: product.id, name: line.name, quantity: (wanted.get(item.id)?.quantity || 0) + line.quantity });
  }
  const hold: Array<{ productId: string; inventoryItemId: string; quantity: number }> = [];
  // Locked in one order, so two orders arriving together can't hold the same packet.
  for (const id of [...wanted.keys()].sort()) {
    const { productId, quantity, name } = wanted.get(id)!;
    await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE id = ${id} FOR UPDATE`;
    const free = await sellableQty(tx, await tx.inventoryItem.findUniqueOrThrow({ where: { id } }));
    if (free + 0.0001 < quantity) problems.push(`"${name}": only ${Math.floor(free)} of ${quantity} in stock`);
    if (free > 0.0001) hold.push({ productId, inventoryItemId: id, quantity: Math.min(free, quantity) });
  }
  if (hold.length) await InventoryReservationService.reserveStock(tx, { onlineOrderId: orderId }, hold);
  return problems.length ? `${problems.join('. ')}.` : null;
}

/** The bank accounts of HQ: the store's payments are settled into one of them. */
async function hqBankAccounts(hqId: string) {
  return prisma.account.findMany({ where: { type: 'BANK', status: 'ACTIVE', OR: [{ franchiseId: null }, { franchiseId: hqId }] }, select: { id: true, name: true, franchiseId: true, accountCode: true }, orderBy: { name: 'asc' } });
}

async function lock(tx: any, id: string) {
  await tx.$queryRaw`SELECT id FROM "OnlineOrder" WHERE id = ${id} FOR UPDATE`;
  const order = await tx.onlineOrder.findUnique({ where: { id } });
  if (!order) throw new AppError('Online order not found.', 404);
  return order;
}

const audit = (tx: any, action: string, order: any, actor: Actor, extra: any = {}) => writeAuditLog(tx, {
  module: 'ONLINE_ORDER', action, recordId: order.id, newValue: { orderNumber: order.orderNumber, ...extra },
  actor: actor?.userId ? { userId: actor.userId, role: actor.role, franchiseId: actor.franchiseId ?? null } as any : null,
});

export class OnlineOrderService {
  // ── From the store ────────────────────────────────────────────────────────

  /** A paid order. The store may send it more than once; only the first one counts. */
  static async receive(input: any) {
    const storeOrderId = text(input?.id, 64), orderNumber = text(input?.orderNumber, 40);
    if (!storeOrderId || !orderNumber) throw bad('The order id and number are required.');
    const items = Array.isArray(input.items) ? input.items : [];
    if (!items.length || items.length > 200) throw bad('The order must have between 1 and 200 items.');
    const placedAt = new Date(input.createdAt || Date.now());
    const address = input.address && typeof input.address === 'object' && !Array.isArray(input.address) ? input.address : {};
    const data = {
      storeOrderId, orderNumber, address,
      customerName: text(input.customer?.name, 120) || text((address as any).name, 120) || 'Online customer',
      customerPhone: text(input.customer?.phone, 20) || text((address as any).phone, 20),
      customerEmail: text(input.customer?.email, 160),
      subtotal: money(input.subtotal, 'subtotal'), discount: money(input.discount ?? 0, 'discount'),
      deliveryFee: money(input.deliveryFee ?? 0, 'delivery fee'), total: money(input.total, 'total'),
      paymentRef: text(input.paymentRef, 80), notes: text(input.notes, 2000),
      placedAt: Number.isNaN(placedAt.getTime()) ? new Date() : placedAt, storeStatus: 'CONFIRMED',
      items: {
        create: items.map((i: any) => {
          const quantity = Number(i?.quantity);
          if (!Number.isInteger(quantity) || quantity < 1) throw bad('Invalid quantity in the order.');
          return { storeItemId: text(i.id, 64), sku: text(i.sku, 80), name: text(i.name, 200) || 'Item', quantity, unitPrice: money(i.unitPrice, 'price') };
        }),
      },
    };
    const saved = () => prisma.onlineOrder.findUnique({ where: { storeOrderId } });
    const before = await saved();
    if (before) return { order: before, created: false };
    try {
      const order = await prisma.$transaction(async tx => {
        const created = await tx.onlineOrder.create({ data });
        const problem = await holdStock(tx, created.id);
        await audit(tx, 'RECEIVED', created, undefined, { total: created.total, problem });
        return tx.onlineOrder.update({ where: { id: created.id }, data: { problem } });
      });
      try {
        SocketService.notify('new-website-order', null, { id: order.id, orderNumber: order.orderNumber, customerName: order.customerName, total: order.total });
      } catch (error: any) {
        // The order is saved; the menu still finds it on its next check.
        console.error('[online-store] new order not announced:', error.message);
      }
      return { order, created: true };
    } catch (error: any) {
      const winner = error?.code === 'P2002' ? await saved() : null;
      if (winner) return { order: winner, created: false };
      throw error;
    }
  }

  /** The store cancelled and refunded the order. */
  static async cancelledByStore(storeOrderId: unknown) {
    const found = await prisma.onlineOrder.findUnique({ where: { storeOrderId: String(storeOrderId || '') } });
    // Not here yet: the store sends the order again first, then the cancel.
    if (!found) throw new AppError('Online order not found.', 404);
    return this.markCancelled(found.id, undefined);
  }

  private static async markCancelled(id: string, actor: Actor) {
    return prisma.$transaction(async tx => {
      const order = await lock(tx, id);
      if (order.status === 'CANCELLED') return order;
      if (['SHIPPED', 'DELIVERED'].includes(order.status)) {
        return tx.onlineOrder.update({
          where: { id },
          data: { storeStatus: 'CANCELLED', problem: 'Cancelled and refunded on the website after it was shipped. When the goods come back, enter a Sales Return for its invoice.' },
        });
      }
      await freeOnlineOrderStock(tx, id);
      await audit(tx, 'CANCELLED', order, actor);
      return tx.onlineOrder.update({ where: { id }, data: { status: 'CANCELLED', storeStatus: 'CANCELLED', cancelledAt: new Date(), problem: null, syncError: null } });
    });
  }

  // ── In the ERP ────────────────────────────────────────────────────────────

  static async list(query: { status?: string; search?: string; page?: any; limit?: any }) {
    const limit = Math.min(100, Math.max(1, Math.floor(Number(query.limit)) || 25)), page = Math.max(1, Math.floor(Number(query.page)) || 1);
    const search = text(query.search, 80);
    const where: any = {
      ...(query.status === 'PROBLEM' ? { problem: { not: null } } : query.status && STORE_STATUS[query.status] ? { status: query.status } : {}),
      ...(search ? { OR: ['orderNumber', 'customerName', 'customerPhone', 'trackingNumber'].map(field => ({ [field]: { contains: search, mode: 'insensitive' } })) } : {}),
    };
    const [orders, total, groups, problems] = await Promise.all([
      prisma.onlineOrder.findMany({ where, include: { items: { orderBy: { id: 'asc' } } }, orderBy: { placedAt: 'desc' }, skip: (page - 1) * limit, take: limit }),
      prisma.onlineOrder.count({ where }),
      prisma.onlineOrder.groupBy({ by: ['status'], _count: { _all: true } }),
      prisma.onlineOrder.count({ where: { problem: { not: null } } }),
    ]);
    const invoices = await prisma.order.findMany({ where: { id: { in: orders.map(o => o.erpOrderId).filter(Boolean) as string[] } }, select: { id: true, invoiceNum: true } });
    const hq = await FranchiseService.getHqFranchiseOrNull(prisma);
    const numberOf = new Map(invoices.map(i => [i.id, i.invoiceNum]));
    return {
      orders: orders.map(o => ({ ...o, invoiceNum: o.erpOrderId ? numberOf.get(o.erpOrderId) ?? null : null })),
      total, page, pages: Math.ceil(total / limit),
      counts: { ...Object.fromEntries(groups.map(g => [g.status, g._count._all])), PROBLEM: problems },
      connected: storeConfigured(), lastStockSync, accounts: hq ? await hqBankAccounts(hq.id) : [],
    };
  }

  /** The website's own sales numbers, asked from it each time. Only what the screen shows is passed on. */
  static async websiteDashboard() {
    let reply: any;
    try { reply = await callStore({ event: 'DASHBOARD' }); } catch (error: any) {
      throw error instanceof StoreError ? new AppError(error.message, 502) : error;
    }
    if (!reply?.stats) throw new AppError('The website did not send its dashboard. Update the website server.', 502);
    return {
      stats: reply.stats,
      recentOrders: (reply.recentOrders || []).map((o: any) => ({
        id: o.id, orderNumber: o.orderNumber, status: o.status, paymentStatus: o.paymentStatus, total: Number(o.total), createdAt: o.createdAt, customerName: o.user?.name || 'Online customer',
      })),
      topProducts: (reply.topProducts || []).map((p: any) => ({ id: p.id, name: p.name || 'Item', totalSold: Number(p.totalSold) || 0 })),
      ordersByStatus: (reply.ordersByStatus || []).map((s: any) => ({ status: s.status, count: Number(s._count?.id) || 0 })),
    };
  }

  /** Orders HQ has not looked at yet. One cancelled before that needs no attention. */
  static async unseen() {
    return { count: await prisma.onlineOrder.count({ where: { seenAt: null, status: { not: 'CANCELLED' } } }) };
  }

  /** The orders that were on the screen; one that arrived meanwhile stays unseen. */
  static async markSeen(ids: unknown) {
    if (!Array.isArray(ids) || ids.length > 100 || ids.some(i => typeof i !== 'string')) throw bad('Invalid order list.');
    await prisma.onlineOrder.updateMany({ where: { id: { in: ids }, seenAt: null }, data: { seenAt: new Date() } });
    return this.unseen();
  }

  /** Looks for the products and stock again, after they were added. */
  static async recheck(id: string, actor: Actor) {
    await this.refreshSkus(id);
    return prisma.$transaction(async tx => {
      const order = await lock(tx, id);
      if (!['NEW', 'PACKED'].includes(order.status)) throw new AppError('Only orders not yet shipped can be checked again.', 409);
      const problem = await holdStock(tx, id);
      await audit(tx, 'RECHECKED', order, actor, { problem });
      return tx.onlineOrder.update({ where: { id }, data: { problem } });
    });
  }

  /** A SKU corrected on the website after the order was placed. Without an answer the saved SKUs are used. */
  private static async refreshSkus(id: string) {
    const order = await prisma.onlineOrder.findUnique({ where: { id }, include: { items: true } });
    if (!order || !storeConfigured() || order.items.every(i => i.productId)) return;
    const reply = await callStore({ event: 'ITEMS', orderId: order.storeOrderId }).catch(() => null);
    for (const item of Array.isArray(reply?.items) ? reply.items : []) {
      const sku = text(item?.sku, 80);
      if (sku && item.id) await prisma.onlineOrderItem.updateMany({ where: { onlineOrderId: id, storeItemId: String(item.id) }, data: { sku } });
    }
  }

  static async pack(id: string, actor: Actor) {
    const order = await prisma.onlineOrder.findUnique({ where: { id } });
    if (!order) throw new AppError('Online order not found.', 404);
    if (order.status !== 'NEW') throw new AppError(`This order is already ${order.status.toLowerCase()}.`, 409);
    if (order.problem) throw new AppError(`Solve this first: ${order.problem}`, 409);
    // The store answers first: the customer may have cancelled a moment ago.
    await this.tellStore(order, 'PACKED');
    return prisma.$transaction(async tx => {
      const now = await lock(tx, id);
      if (now.status !== 'NEW') return now;
      await audit(tx, 'PACKED', now, actor);
      return tx.onlineOrder.update({ where: { id }, data: { status: 'PACKED', storeStatus: 'PROCESSING', packedAt: new Date(), syncError: null } });
    });
  }

  /** Makes the GST invoice, records the online payment and takes the goods out of HQ's stock. */
  static async ship(id: string, input: { accountId?: unknown; courierName?: unknown; trackingNumber?: unknown }, actor: Actor) {
    const order = await prisma.onlineOrder.findUnique({ where: { id }, include: { items: { orderBy: { id: 'asc' } } } });
    if (!order) throw new AppError('Online order not found.', 404);
    if (order.status !== 'PACKED') throw new AppError(`Only packed orders can be shipped (this one is ${order.status.toLowerCase()}).`, 409);
    if (order.problem) throw new AppError(`Solve this first: ${order.problem}`, 409);
    const { hq, where } = await hqStock(prisma);
    const lines: Parameters<typeof onlineInvoiceLines>[0] = [];
    for (const item of order.items) {
      const product = item.productId ? await prisma.product.findUnique({ where: { id: item.productId } }) : null;
      const stock = product?.sku ? await prisma.inventoryItem.findFirst({ where: { sku: product.sku, ...where }, orderBy: { currentStock: 'desc' } }) : null;
      if (!product || !stock) throw new AppError(`"${item.name}" is not linked to an ERP product. Use "Check again".`, 409);
      lines.push({ productId: product.id, name: product.name, quantity: item.quantity, unitPrice: item.unitPrice, gst: stock.gstRate ?? product.taxPercent ?? 0 });
    }
    const accounts = await hqBankAccounts(hq.id);
    const account = input.accountId ? accounts.find(a => a.id === input.accountId) : accounts.length === 1 ? accounts[0] : accounts.find(a => operationKind(a) === 'ONLINE');
    if (!account) throw bad(accounts.length ? 'Choose the bank account that receives the online payments.' : 'Add a bank account for HQ in Accounts first. The online payment is posted to it.');
    const customer = await this.customerFor(order, hq.id);
    const address: any = order.address || {};
    await FinanceService.createInvoice({
      onlineOrder: { id, account, courierName: text(input.courierName, 80), trackingNumber: text(input.trackingNumber, 80) },
      franchiseId: hq.id, partyType: 'CUSTOMER', customerId: customer.id, partyId: customer.id,
      items: onlineInvoiceLines(lines, order.discount),
      deliveryCharge: order.deliveryFee, receivedAmount: order.total, paymentMode: 'BANK_TRANSFER', paymentType: 'BANK_TRANSFER',
      stateOfSupply: text(address.state, 60) || undefined,
      notes: `Online order ${order.orderNumber}${order.paymentRef ? `, payment ${order.paymentRef}` : ''}`,
      createdBy: actor?.fullName || actor?.email || 'Online store', actor: actor as any,
    } as any);
    return this.afterCommit(id);
  }

  static async deliver(id: string, actor: Actor) {
    await prisma.$transaction(async tx => {
      const order = await lock(tx, id);
      if (order.status !== 'SHIPPED') throw new AppError(`Only shipped orders can be marked delivered (this one is ${order.status.toLowerCase()}).`, 409);
      await audit(tx, 'DELIVERED', order, actor);
      await tx.onlineOrder.update({ where: { id }, data: { status: 'DELIVERED', deliveredAt: new Date() } });
    });
    return this.afterCommit(id);
  }

  /** The store refunds the customer, so it has to accept the cancel before anything changes here. */
  static async cancel(id: string, actor: Actor) {
    const order = await prisma.onlineOrder.findUnique({ where: { id } });
    if (!order) throw new AppError('Online order not found.', 404);
    if (order.status === 'CANCELLED') return order;
    if (!['NEW', 'PACKED'].includes(order.status)) throw new AppError('A shipped order cannot be cancelled. Enter a Sales Return when the goods come back.', 409);
    await this.tellStore(order, 'CANCELLED');
    return this.markCancelled(id, actor);
  }

  /** An HQ customer for the invoice. Phone and e-mail are unique across branches, so a branch's customer is never taken over. */
  private static async customerFor(order: any, hqId: string) {
    const contacts = [order.customerPhone && { phone: order.customerPhone }, order.customerEmail && { email: order.customerEmail }].filter(Boolean);
    const known = contacts.length ? await prisma.customer.findMany({ where: { OR: contacts } }) : [];
    const own = known.find(c => !c.franchiseId || c.franchiseId === hqId);
    if (own) return own;
    const address: any = order.address || {};
    const free = (field: 'phone' | 'email', value: string | null) => (value && !known.some(c => c[field] === value) ? value : null);
    return prisma.customer.create({
      data: {
        name: order.customerName, franchiseId: hqId,
        phone: free('phone', order.customerPhone), email: free('email', order.customerEmail),
        address: [address.addressLine1, address.addressLine2].filter(Boolean).join(', ') || null,
        city: text(address.city, 80), state: text(address.state, 60), pincode: text(address.pincode, 10),
      } as any,
    });
  }

  // ── To the store ──────────────────────────────────────────────────────────

  private static async tellStore(order: any, status: string) {
    try {
      await callStore(status === 'CANCELLED'
        ? { event: 'CANCEL', orderId: order.storeOrderId }
        : { event: 'STATUS', orderId: order.storeOrderId, status: STORE_STATUS[status], courierName: order.courierName, trackingNumber: order.trackingNumber });
    } catch (error) {
      if (!(error instanceof StoreError)) throw error;
      if (error.status === 410) {
        await this.markCancelled(order.id, undefined);
        throw new AppError('This order was cancelled on the website. The ERP is updated too.', 409);
      }
      throw new AppError(error.message, 502);
    }
  }

  /** Shipped and delivered are already true here; a store that is down hears about it later. */
  private static async afterCommit(id: string) {
    await this.syncOrder(id);
    return prisma.onlineOrder.findUniqueOrThrow({ where: { id } });
  }

  private static async syncOrder(id: string) {
    const order = await prisma.onlineOrder.findUniqueOrThrow({ where: { id } });
    const target = STORE_STATUS[order.status];
    if (order.storeStatus === target || order.storeStatus === 'CANCELLED') return;
    try {
      await this.tellStore(order, order.status);
      await prisma.onlineOrder.updateMany({ where: { id, status: order.status }, data: { storeStatus: target, syncError: null } });
    } catch (error: any) {
      await prisma.onlineOrder.updateMany({ where: { id, storeStatus: { not: 'CANCELLED' } }, data: { syncError: String(error.message).slice(0, 300) } });
    }
  }

  /** Sends statuses the store has not heard yet. */
  static async syncStatuses() {
    const waiting = await prisma.onlineOrder.findMany({
      where: { OR: [{ status: 'SHIPPED', storeStatus: { notIn: ['SHIPPED', 'CANCELLED'] } }, { status: 'DELIVERED', storeStatus: { notIn: ['DELIVERED', 'CANCELLED'] } }] },
      select: { id: true }, orderBy: { updatedAt: 'asc' }, take: 50,
    });
    for (const { id } of waiting) await this.syncOrder(id);
  }

  /** What the store may sell of every HQ finished product, in whole packets. */
  static async storeStock(): Promise<Array<{ sku: string; quantity: number }>> {
    const { where } = await hqStock(prisma);
    const items = await prisma.inventoryItem.findMany({ where, select: { id: true, sku: true, currentStock: true } });
    const bySku = new Map<string, number>();
    for (const item of items) {
      if (item.sku) bySku.set(item.sku, Math.max(bySku.get(item.sku) || 0, Math.floor(await sellableQty(prisma, item) + 0.0001)));
    }
    return [...bySku].map(([sku, quantity]) => ({ sku, quantity }));
  }

  /** Sends the stock that changed since last time (everything when `all`). */
  static async syncStock(all = false) {
    const stock = await this.storeStock();
    const changed = all ? stock : stock.filter(s => sentStock.get(s.sku) !== s.quantity);
    if (changed.length) {
      let reply: any;
      try { reply = await callStore({ event: 'STOCK', stock: changed, full: all }); } catch (error: any) {
        throw error instanceof StoreError ? new AppError(error.message, 502) : error;
      }
      for (const s of changed) sentStock.set(s.sku, s.quantity);
      lastStockSync = { at: new Date().toISOString(), unlinked: all ? (reply?.unlinked || []) : lastStockSync?.unlinked || [] };
    }
    return { sent: changed.length, lastStockSync };
  }
}

/** Keeps the store's stock and statuses up to date. Does nothing until the store is connected. */
export function startOnlineStoreSync(everyMs = 20_000) {
  if (!storeConfigured()) return;
  let busy = false, round = 0;
  const run = async () => {
    if (busy) return;
    busy = true;
    try {
      await OnlineOrderService.syncStatuses();
      // Everything again every ten minutes, in case the store's numbers were changed there.
      await OnlineOrderService.syncStock(round % 30 === 0);
      round++;
    } catch (error: any) {
      console.error('[online-store] sync failed:', error.message);
    } finally { busy = false; }
  };
  setInterval(run, everyMs).unref();
  void run();
}
