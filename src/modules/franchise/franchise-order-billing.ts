import { FranchiseLedgerRefType, LedgerType, ProductType } from '@prisma/client';
import { AppError } from '../../middleware/error.middleware';
import { InventoryService } from '../inventory/inventory.service';
import { InventoryReservationService } from '../inventory/inventory-reservation.service';

/**
 * A franchise order and the invoice HQ raises for it are one sale.
 *
 * Stock: the goods leave HQ once, when the order is dispatched. The invoice
 * only fixes what is sent (quantities and lots); it never issues stock itself.
 * Money: a payment on either document settles both.
 */

const round2 = (n: number) => Math.round(n * 100) / 100;
const hasLeftHq = (status: string) => status === 'DISPATCHED' || status === 'DELIVERED';

async function hqItemFor(tx: any, hqId: string | null | undefined, product: { sku?: string | null; name: string }) {
  return tx.inventoryItem.findFirst({
    where: {
      OR: [{ franchiseId: null }, ...(hqId ? [{ franchiseId: hqId }] : [])],
      AND: [product.sku
        ? { sku: { equals: product.sku, mode: 'insensitive' } }
        : { name: { equals: product.name, mode: 'insensitive' } }],
    },
  });
}

/** The live (not cancelled) HQ invoice raised for a franchise order, if any. */
export async function activeInvoiceForOrder(tx: any, franchiseOrderId: string) {
  const sale = await tx.order.findFirst({
    where: { sourceQuotationId: franchiseOrderId, status: { not: 'CANCELLED' }, invoice: { status: { not: 'CANCELLED' } } },
    include: { invoice: true },
    orderBy: { createdAt: 'desc' },
  });
  return sale?.invoice ? { ...sale.invoice, invoiceNum: sale.invoiceNum as string } : null;
}

// ─── Stock ──────────────────────────────────────────────────────────────────

/** Frees what the order holds, so the bill can pick lots from it and hold them again. */
export async function freeOrderStockForBilling(tx: any, order: { id: string; status: string }) {
  if (hasLeftHq(order.status)) return;
  const held = await tx.inventoryReservation.findUnique({ where: { franchiseOrderId: order.id }, include: { allocations: true } });
  if (!held) return;
  if (held.allocations.some((a: any) => a.consumedQty > 0)) throw new AppError('This order has stock already issued against it and cannot be billed again.', 409);
  await tx.inventoryReservationAllocation.deleteMany({ where: { reservationId: held.id } });
  await tx.inventoryReservation.delete({ where: { id: held.id } });
}

type BilledLine = { productId?: string | null; quantity: number; unit?: string | null; price: number; inventoryBatchId?: string | null };

/**
 * HQ may bill other quantities than were ordered. The order's lines follow the
 * bill, so the branch is sent and credited exactly what it pays for, and the
 * billed quantities are held for the order (on the billed lots where chosen).
 */
export async function matchOrderToInvoice(tx: any, order: { id: string; status: string; orderType: string }, hqId: string | null | undefined, lines: BilledLine[]) {
  if (hasLeftHq(order.status)) return null;

  const billed = new Map<string, { product: any; item: any; quantity: number; value: number; lots: Array<{ batchId: string | null; quantity: number }> }>();
  for (const line of lines) {
    if (!line.productId || !(line.quantity > 0)) continue;
    const product = await tx.product.findFirst({ where: { OR: [{ id: line.productId }, { sku: line.productId }] } });
    if (!product) continue;
    const item = billed.get(product.id)?.item ?? await hqItemFor(tx, hqId, product);
    const qty = item ? (await InventoryService.convertUnitToBase(item.id, line.unit || 'NONE', line.quantity, tx)).requiredBaseQty : line.quantity;
    const entry = billed.get(product.id) || { product, item, quantity: 0, value: 0, lots: [] };
    entry.quantity += qty;
    entry.value += line.price * line.quantity;
    entry.lots.push({ batchId: line.inventoryBatchId || null, quantity: qty });
    billed.set(product.id, entry);
  }
  // A bill made only of typed-in lines says nothing about the goods.
  if (!billed.size) return null;

  const before = await tx.franchiseOrderItem.findMany({ where: { orderId: order.id }, include: { product: { select: { name: true } } } });
  const changes: Array<{ product: string; from: number; to: number }> = [];
  for (const old of before) {
    const line = billed.get(old.productId);
    if (!line) {
      await tx.franchiseOrderItem.delete({ where: { id: old.id } });
      changes.push({ product: old.product.name, from: old.quantity, to: 0 });
      continue;
    }
    if (Math.abs(line.quantity - old.quantity) > 0.0001) changes.push({ product: old.product.name, from: old.quantity, to: line.quantity });
    await tx.franchiseOrderItem.update({ where: { id: old.id }, data: { quantity: line.quantity, unitPrice: line.value / line.quantity, totalAmount: round2(line.value) } });
  }
  for (const [productId, line] of billed) {
    if (before.some((old: any) => old.productId === productId)) continue;
    await tx.franchiseOrderItem.create({ data: { orderId: order.id, productId, quantity: line.quantity, unitPrice: line.value / line.quantity, totalAmount: round2(line.value), productType: line.product.productType } });
    changes.push({ product: line.product.name, from: 0, to: line.quantity });
  }

  const toHold: Array<{ productId: string; inventoryItemId: string; quantity: number; batchId?: string }> = [];
  for (const [productId, line] of billed) {
    if (line.product.productType !== ProductType.FINISHED_GOOD) continue;
    const onHand = line.item ? line.item.currentStock - await InventoryReservationService.heldQty(tx, line.item.id) : 0;
    if (onHand + 0.0001 < line.quantity) {
      // A make-to-order request is billed before it is produced: it is held at dispatch.
      if (order.orderType !== 'STOCK') return changes;
      throw new AppError(`Insufficient stock for "${line.product.name}". Available: ${Math.max(0, round2(onHand))}, Required: ${line.quantity}. Invoice creation blocked.`, 400);
    }
    for (const lot of line.lots) toHold.push({ productId, inventoryItemId: line.item.id, quantity: lot.quantity, batchId: lot.batchId || undefined });
  }
  // Chosen lots first, so a line without a lot does not take them.
  toHold.sort((a, b) => Number(!!b.batchId) - Number(!!a.batchId));
  if (toHold.length) await InventoryReservationService.reserveStock(tx, order.id, toHold);
  return changes;
}

// ─── Money ──────────────────────────────────────────────────────────────────

/** Everything paid towards the order: by the branch on the order, and to HQ on its invoice. */
export async function franchiseOrderPaidAmount(tx: any, order: { id: string; orderNumber: string }, invoiceId?: string | null): Promise<number> {
  const onOrder = await tx.payment.aggregate({
    where: { linkedDocId: { in: [order.orderNumber, order.id] }, status: 'SUCCESS', isCancelled: false },
    _sum: { paidAmount: true },
  });
  let onInvoice = 0;
  if (invoiceId) {
    const direct = await tx.payment.aggregate({ where: { invoiceId, status: 'PAID', isCancelled: false }, _sum: { paidAmount: true } });
    const shared = await tx.paymentAllocation.aggregate({ where: { invoiceId, payment: { status: 'PAID', isCancelled: false, invoiceId: null } }, _sum: { amount: true } });
    onInvoice = (direct._sum.paidAmount || 0) + (shared._sum.amount || 0);
  }
  return round2((onOrder._sum.paidAmount || 0) + onInvoice);
}

const paidStatus = (paid: number, total: number) => paid >= total - 0.01 ? 'PAID' : paid > 0.009 ? 'PARTIAL' : 'UNPAID';

/** Sets the paid status of the order, and of its invoice, from the payments themselves. */
export async function syncFranchiseOrderPaid(tx: any, franchiseOrderId: string) {
  const order = await tx.franchiseOrder.findUnique({ where: { id: franchiseOrderId } });
  if (!order) return;
  const invoice = await activeInvoiceForOrder(tx, franchiseOrderId);

  if (invoice) {
    // Reports read an invoice's receipts from its allocations: give each
    // branch payment its share of the invoice, once.
    const payments = await tx.payment.findMany({
      where: { linkedDocId: { in: [order.orderNumber, order.id] }, status: 'SUCCESS', isCancelled: false },
      include: { allocations: { where: { invoiceId: invoice.id } } },
      orderBy: { createdAt: 'asc' },
    });
    let room = invoice.finalAmount - await franchiseOrderPaidAmount(tx, order, invoice.id)
      + payments.reduce((s: number, p: any) => s + (p.allocations.length ? 0 : p.paidAmount), 0);
    for (const p of payments) {
      if (p.allocations.length) continue;
      const amount = round2(Math.min(p.paidAmount, room));
      if (amount < 0.01) break;
      await tx.paymentAllocation.create({ data: { paymentId: p.id, invoiceId: invoice.id, amount } });
      room -= amount;
    }
  }

  const paid = await franchiseOrderPaidAmount(tx, order, invoice?.id);
  await tx.franchiseOrder.update({ where: { id: order.id }, data: { paymentStatus: paidStatus(paid, order.totalAmount) } });
  if (invoice) {
    const status = paidStatus(paid, invoice.finalAmount);
    await tx.invoice.update({ where: { id: invoice.id }, data: { status: status === 'UNPAID' ? 'PENDING' : status } });
    await tx.order.update({ where: { id: invoice.orderId }, data: { paymentStatus: status } });
  }
}

/** The franchise order an invoice was raised for, if any. */
export async function franchiseOrderOfInvoice(tx: any, invoiceId: string) {
  const invoice = await tx.invoice.findUnique({ where: { id: invoiceId }, select: { order: { select: { sourceQuotationId: true, partyType: true } } } });
  if (invoice?.order?.partyType !== 'FRANCHISE' || !invoice.order.sourceQuotationId) return null;
  return tx.franchiseOrder.findUnique({ where: { id: invoice.order.sourceQuotationId } });
}

/** Moves a franchise's account with HQ, under a lock. Positive = it owes more. */
export async function postFranchiseLedger(tx: any, entry: { franchiseId: string; change: number; referenceType: FranchiseLedgerRefType; referenceId: string; note: string }) {
  const amount = round2(Math.abs(entry.change));
  if (amount < 0.01) return;
  await tx.$queryRaw`SELECT id FROM "Franchise" WHERE id = ${entry.franchiseId} FOR NO KEY UPDATE`;
  const franchise = await tx.franchise.findUniqueOrThrow({ where: { id: entry.franchiseId }, select: { outstandingAmount: true } });
  const balanceAfter = round2((franchise.outstandingAmount || 0) + (entry.change > 0 ? amount : -amount));
  await tx.franchiseLedger.create({
    data: { franchiseId: entry.franchiseId, type: entry.change > 0 ? LedgerType.DEBIT : LedgerType.CREDIT, amount, balanceAfter, referenceType: entry.referenceType, referenceId: entry.referenceId, note: entry.note },
  });
  await tx.franchise.update({ where: { id: entry.franchiseId }, data: { outstandingAmount: balanceAfter } });
}

/** Money HQ received on the invoice also reduces what the branch owes on the order. */
export async function applyInvoiceReceiptToOrder(tx: any, payment: { id: string; paymentNumber?: string | null }, invoiceId: string, amount: number) {
  const order = await franchiseOrderOfInvoice(tx, invoiceId);
  if (!order) return;
  await postFranchiseLedger(tx, {
    franchiseId: order.franchiseId, change: -amount, referenceType: FranchiseLedgerRefType.PAYMENT, referenceId: payment.id,
    note: `Payment #${payment.paymentNumber || payment.id} received by HQ for order ${order.orderNumber}`,
  });
  await syncFranchiseOrderPaid(tx, order.id);
}
