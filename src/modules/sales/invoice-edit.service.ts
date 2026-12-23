import { createHash, randomUUID } from 'crypto';
import prisma from '../../lib/prisma';
import { writeAuditLog } from '../../lib/audit-log';
import { AppError } from '../../middleware/error.middleware';
import { requirePlaceOfSupply } from '../../utils/gst-tax.util';
import { assertBillablePrice, assertChannelPrice, resolvePartyChannel, resolveSellingPrice } from '../../utils/selling-price.util';
import { resolveSkuPriceMaster } from '../../utils/sku-pricing';
import { InventoryService } from '../inventory/inventory.service';
import { InvoiceFulfilmentService } from './invoice-fulfilment.service';
import { scopeWhere } from './lot-pricing.service';

/**
 * Editing a saved sale invoice in place: same number, same date, same party.
 * Stock, the customer's ledger, the payment status and the GST figures follow
 * the new lines; what was there before is kept in the audit log.
 *
 * Lines already on the invoice keep the price they were billed at. A line
 * added now takes the party's current price, as a new invoice would.
 */

type Actor = { userId: string; role: string; franchiseId?: string | null };
export type InvoiceEditInput = {
  /** From `forEdit`; refuses the save when someone changed the invoice meanwhile. */
  stamp?: string;
  /** Left out: the lines stay as they are. */
  items?: Array<{ id?: string; productId?: string; quantity: number; discountPct?: number }>;
  roundOffEnabled?: boolean;
  stateOfSupply?: string;
  customerName?: string;
  description?: string | null;
  notes?: string | null;
  termsAndConditions?: string | null;
};

const EPS = 0.0001;
const EDITED = 'INVOICE_EDIT';
const COUNTER_BILL = 'POS Counter Billing Sale';
const GST_RATES = [0, 0.25, 3, 5, 12, 18, 28, 40];
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '') || null;

class Preview extends Error {
  constructor(readonly result: any) { super('preview'); Object.setPrototypeOf(this, new.target.prototype); }
}

/** The GST % a saved line was billed at: its tax over the amount it was charged on. */
function billedRate(taxAmount: number, base: number, masterRate: number): number {
  if (!(base > 0)) return masterRate;
  const rate = (taxAmount / base) * 100;
  const slack = 0.6 / base + 0.001; // half a paisa of rounding, as a %
  return [masterRate, ...GST_RATES].find(known => Math.abs(known - rate) <= slack) ?? rate;
}

async function load(tx: any, id: string, user: Actor) {
  const invoice = await tx.invoice.findFirst({
    where: { OR: [{ id }, { orderId: id }] },
    include: {
      payments: true,
      allocations: { include: { payment: true } },
      order: { include: { customer: true, payments: true, orderItems: { include: { product: true } } } },
    },
  });
  if (!invoice?.order) throw new AppError('Invoice not found.', 404);
  if (user.role !== 'SUPER_ADMIN' && (!user.franchiseId || user.franchiseId !== invoice.order.franchiseId)) {
    throw new AppError('This invoice belongs to another branch.', 403);
  }
  return invoice;
}

function receivedOn(invoice: any): number {
  const live = (p: any) => p && !p.isCancelled && ['PAID', 'SUCCESS'].includes(p.status) && p.flow !== 'OUT';
  const direct = new Map<string, number>();
  for (const p of [...invoice.payments, ...invoice.order.payments]) if (live(p)) direct.set(p.id, p.paidAmount || 0);
  const shared = invoice.allocations.filter((a: any) => live(a.payment) && !direct.has(a.payment.id)).reduce((s: number, a: any) => s + a.amount, 0);
  return r2([...direct.values()].reduce((s, n) => s + n, 0) + shared);
}

/** Why the products and amounts of this invoice can't change; null when they can. */
async function lineLock(tx: any, invoice: any): Promise<string | null> {
  const order = invoice.order;
  if (order.paymentStatus === 'PAID' && receivedOn(invoice) < invoice.finalAmount - 1) return 'This invoice is marked paid without a receipt for the full amount, so its products and amounts cannot change.';
  if (await tx.returnOrder.count({ where: { posOrderId: order.id, status: { not: 'REJECTED' } } })) return 'Goods were returned on this invoice, so its products and amounts cannot change.';
  if (await tx.eWayBill.count({ where: { sourceType: 'SALE_INVOICE', sourceId: { in: [invoice.id, order.id] }, status: { in: ['PROCESSING', 'GENERATED'] } } })) return 'An e-way bill was made for this invoice. Cancel the e-way bill to change products or amounts.';
  if (order.orderType === 'ONLINE' || await tx.onlineOrder.count({ where: { erpOrderId: order.id } })) return 'This is a website order the customer already paid for, so its products and amounts cannot change.';
  if (order.sourceQuotationId && await tx.franchiseOrder.count({ where: { id: order.sourceQuotationId } })) return 'This invoice bills a franchise order, so its products and amounts follow that order.';
  if (await tx.deliveryChallan.count({ where: { convertedOrderId: order.id } })) return 'This invoice bills a delivered challan, so its products and amounts follow that challan.';
  return null;
}

const stampOf = (invoice: any) => createHash('sha1').update(JSON.stringify([
  invoice.status, invoice.finalAmount, invoice.roundOff, invoice.notes, invoice.description, invoice.termsAndConditions,
  invoice.order.stateOfSupply, invoice.order.customerName, invoice.order.inventory_deducted,
  [...invoice.order.orderItems].sort((a: any, b: any) => a.id.localeCompare(b.id)).map((l: any) => [l.id, l.productId, l.quantity, l.price, l.discountPct, l.taxAmount]),
])).digest('hex');

const isCounterBill = (invoice: any) => String(invoice.description || '').startsWith(COUNTER_BILL);
const isRounded = (invoice: any) => Math.abs(invoice.roundOff) > 0.001 || Number.isInteger(invoice.finalAmount);

/** Quantity of each line that has already left on a dispatch; empty when stock left with the bill itself. */
async function dispatchedByLine(tx: any, orderId: string) {
  const state = await InvoiceFulfilmentService.state(tx, orderId);
  return new Map<string, number>(state.lines.map((l: any) => [l.orderItemId, l.fulfilledQty]));
}

export class InvoiceEditService {
  static async forEdit(id: string, user: Actor) {
    const invoice = await load(prisma, id, user);
    if (invoice.status === 'CANCELLED') throw new AppError('A cancelled invoice cannot be edited.', 409);
    const order = invoice.order;
    const locked = await lineLock(prisma, invoice);
    const deferred = await InvoiceFulfilmentService.isDeferred(prisma, order.id);
    const gone = deferred ? await dispatchedByLine(prisma, order.id) : new Map<string, number>();
    const counter = isCounterBill(invoice);
    return {
      id: invoice.id, stamp: stampOf(invoice), invoiceNum: order.invoiceNum, createdAt: invoice.createdAt,
      partyType: order.partyType || 'CUSTOMER', partyName: order.customerName || order.customer?.name || 'Walk-in Customer',
      partyNameEditable: !order.customerId && !order.partyId,
      linesLocked: locked, counterBill: counter, received: receivedOn(invoice), markedPaid: order.paymentStatus === 'PAID',
      finalAmount: invoice.finalAmount, roundOffEnabled: counter || isRounded(invoice),
      stateOfSupply: order.stateOfSupply, description: counter ? null : invoice.description, notes: invoice.notes, termsAndConditions: invoice.termsAndConditions,
      items: order.orderItems.map((l: any) => ({
        id: l.id, productId: l.productId, productName: l.product?.name || 'Item', sku: l.product?.sku || null, unit: l.unit,
        quantity: l.quantity, price: l.price, discountPct: l.discountPct, taxAmount: l.taxAmount, totalAmount: l.totalAmount, lotNumber: l.lotNumber, dispatchedQty: gone.get(l.id) || 0,
      })),
    };
  }

  /** `preview` runs every check and total and saves nothing. */
  static async edit(id: string, input: InvoiceEditInput, user: Actor, preview = false) {
    try {
      return await prisma.$transaction(async tx => {
        const result = await this.apply(tx, id, input || {}, user);
        if (preview) throw new Preview(result);
        return result;
      }, { timeout: 20_000 });
    } catch (error) {
      if (error instanceof Preview) return error.result;
      throw error;
    }
  }

  private static async apply(tx: any, id: string, input: InvoiceEditInput, user: Actor) {
    const found = await load(tx, id, user);
    // Same order as cancelling; dispatch and receipts wait on these rows.
    await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ${found.id} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${found.orderId} FOR UPDATE`;
    const invoice = await load(tx, found.id, user);
    const order = invoice.order;
    if (invoice.status === 'CANCELLED' || order.status === 'CANCELLED') throw new AppError('A cancelled invoice cannot be edited.', 409);
    if (input.stamp && input.stamp !== stampOf(invoice)) throw new AppError('This invoice was changed by someone else. Close and open it again.', 409);

    const counter = isCounterBill(invoice);
    const locked = await lineLock(tx, invoice);
    const received = receivedOn(invoice);
    const before = this.snapshot(invoice);

    const details: any = {};
    if (input.notes !== undefined) details.notes = text(input.notes);
    if (input.termsAndConditions !== undefined) details.termsAndConditions = text(input.termsAndConditions);
    // A counter bill is recognised by its description.
    if (input.description !== undefined && !counter) details.description = text(input.description);

    const orderChange: any = {};
    if (input.customerName !== undefined && !order.customerId && !order.partyId) orderChange.customerName = text(input.customerName);
    // Goods sold over the counter are always supplied in the seller's own state.
    if (input.stateOfSupply && input.stateOfSupply !== order.stateOfSupply && !counter) {
      if (locked) throw new AppError(locked, 409);
      orderChange.stateOfSupply = await requirePlaceOfSupply(tx, input.stateOfSupply, { partyType: order.partyType, partyId: order.partyId, customerId: order.customerId });
    }

    let planned: any[] | null = null;
    let totals = { subTotal: order.subTotal, taxAmount: order.taxAmount, discountAmount: order.discountAmount, finalAmount: invoice.finalAmount, roundOff: invoice.roundOff };
    const roundOffEnabled = counter || (input.roundOffEnabled ?? isRounded(invoice));
    if (input.items || roundOffEnabled !== (counter || isRounded(invoice))) {
      const lines = await this.planLines(tx, invoice, input.items, counter);
      planned = lines;
      const changed = lines.some(l => l.changed) || lines.length !== order.orderItems.length;
      if (changed || roundOffEnabled !== (counter || isRounded(invoice))) {
        if (locked) throw new AppError(locked, 409);
        totals = this.totals(invoice, lines, counter, roundOffEnabled);
        if (totals.finalAmount < received - 0.01) {
          throw new AppError(`₹${received.toFixed(2)} was already received on this invoice, so the new total (₹${totals.finalAmount.toFixed(2)}) cannot be lower. Cancel that receipt in Payments first, or use Sales Return.`, 409);
        }
        if (changed) await this.saveLines(tx, order, lines, user);
      }
    }

    // Only a new total changes how much of the invoice is paid.
    const paymentStatus = Math.abs(totals.finalAmount - invoice.finalAmount) < 0.01 ? order.paymentStatus : received >= totals.finalAmount - 0.01 ? 'PAID' : received > 0 ? 'PARTIAL' : 'UNPAID';
    await tx.order.update({
      where: { id: order.id },
      data: { ...orderChange, subTotal: totals.subTotal, taxAmount: totals.taxAmount, discountAmount: totals.discountAmount, totalAmount: totals.finalAmount, paymentStatus },
    });
    await tx.invoice.update({
      where: { id: invoice.id },
      data: {
        ...details, totalAmount: counter ? totals.subTotal : totals.subTotal - totals.discountAmount, taxAmount: totals.taxAmount,
        finalAmount: totals.finalAmount, roundOff: totals.roundOff, status: Math.abs(totals.finalAmount - invoice.finalAmount) < 0.01 ? invoice.status : paymentStatus,
      },
    });

    const difference = r2(totals.finalAmount - invoice.finalAmount);
    if (order.customerId && Math.abs(difference) >= 0.01) {
      // Its own row, so the statement shows the change; cancelling the invoice nets it too.
      await tx.customerLedger.create({
        data: {
          customerId: order.customerId, type: difference > 0 ? 'DEBIT' : 'CREDIT', amount: Math.abs(difference), paymentMode: 'CASH',
          referenceType: 'ADJUSTMENT', referenceId: order.id, note: `Invoice #${order.invoiceNum} edited: ₹${invoice.finalAmount.toFixed(2)} to ₹${totals.finalAmount.toFixed(2)}`,
        },
      });
    }

    const after = this.snapshot(await load(tx, invoice.id, user));
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      await writeAuditLog(tx, {
        module: 'FINANCE', action: 'INVOICE_EDITED', recordId: invoice.id, oldValue: before, newValue: after,
        actor: { userId: user.userId, role: user.role, franchiseId: user.franchiseId ?? null },
      });
    }
    return {
      id: invoice.id, invoiceNum: order.invoiceNum, ...totals, paymentStatus, received,
      balance: r2(Math.max(0, totals.finalAmount - received)),
      // In the order they were sent, for the edit window.
      items: planned?.map(l => ({ id: l.old?.id ?? null, price: l.price, discountPct: l.discountPct, taxAmount: l.taxAmount, totalAmount: l.totalAmount })) ?? null,
    };
  }

  private static snapshot(invoice: any) {
    return {
      invoiceNum: invoice.order.invoiceNum, customerName: invoice.order.customerName, stateOfSupply: invoice.order.stateOfSupply,
      finalAmount: invoice.finalAmount, taxAmount: invoice.taxAmount, discountAmount: invoice.order.discountAmount,
      notes: invoice.notes, description: invoice.description, termsAndConditions: invoice.termsAndConditions,
      items: [...invoice.order.orderItems].sort((a: any, b: any) => a.id.localeCompare(b.id)).map((l: any) => ({ id: l.id, product: l.product?.name, quantity: l.quantity, price: l.price, discountPct: l.discountPct, taxAmount: l.taxAmount })),
    };
  }

  /** The lines as they will be saved, priced and taxed. */
  private static async planLines(tx: any, invoice: any, wanted: InvoiceEditInput['items'], counter: boolean): Promise<any[]> {
    const order = invoice.order;
    const saved = new Map<string, any>(order.orderItems.map((l: any) => [l.id, l]));
    const input = wanted ?? order.orderItems.map((l: any) => ({ id: l.id, quantity: l.quantity, discountPct: l.discountPct }));
    if (!Array.isArray(input) || !input.length) throw new AppError('An invoice needs at least one product. To remove everything, cancel the invoice.', 400);
    const seen = new Set<string>();
    const lines: any[] = [];
    for (const row of input) {
      const quantity = Number(row.quantity);
      if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 1e7) throw new AppError('Every product needs a quantity greater than zero.', 400);
      const old = row.id ? saved.get(row.id) : null;
      if (row.id && (!old || seen.has(row.id))) throw new AppError('This invoice was changed by someone else. Close and open it again.', 409);
      if (row.id) seen.add(row.id);
      if (row.discountPct !== undefined && !(Number(row.discountPct) >= 0 && Number(row.discountPct) <= 100)) throw new AppError('Discount must be between 0 and 100%.', 400);

      const product = old?.product ?? (row.productId ? await tx.product.findUnique({ where: { id: row.productId } }) : null);
      if (!product) throw new AppError('Select a product for every line.', 400);
      const stockItem = await this.stockItem(tx, product, order.franchiseId);
      const masterRate = Number(stockItem?.gstRate ?? product.taxPercent ?? 0);

      let price: number, gst: number, discountPct: number;
      if (old) {
        price = old.price;
        const oldGross = r2(old.price * old.quantity);
        const oldBase = counter ? oldGross : oldGross - r2(oldGross * old.discountPct / 100);
        gst = billedRate(old.taxAmount || 0, oldBase, masterRate);
        discountPct = row.discountPct === undefined || Math.abs(Number(row.discountPct) - old.discountPct) < 0.005 ? old.discountPct : Number(row.discountPct);
      } else {
        const channel = await resolvePartyChannel(tx, (order.partyType || 'CUSTOMER') as any, order.partyType === 'CUSTOMER' ? order.customerId || order.partyId : order.partyId);
        const master = product.sku ? await resolveSkuPriceMaster(tx, product.sku) : null;
        price = resolveSellingPrice(channel, (master || stockItem) as any, product) ?? 0;
        assertChannelPrice(channel, price, product.name);
        assertBillablePrice(product, price);
        if (!(price > 0)) throw new AppError(`"${product.name}" has no selling price. Set it in Set Price first.`, 400);
        gst = masterRate;
        const value = channel === 'CUSTOMER' ? Number(stockItem?.discountValue ?? product.discountValue ?? 0) : 0;
        const flat = (stockItem?.discountType || product.discountType) === 'FLAT';
        discountPct = row.discountPct !== undefined ? Number(row.discountPct) : Math.min(100, flat ? (value / price) * 100 : value);
      }

      const changed = !old || Math.abs(old.quantity - quantity) > EPS || old.discountPct !== discountPct;
      const gross = r2(price * quantity);
      const discount = r2(gross * discountPct / 100);
      const taxAmount = old && !changed ? old.taxAmount || 0 : r2((counter ? gross : gross - discount) * gst / 100);
      lines.push({
        id: old?.id ?? randomUUID(), old, product, stockItem, changed, quantity, price, discountPct, gross, discount, taxAmount,
        unit: old?.unit ?? stockItem?.unit ?? 'NONE', totalAmount: counter ? gross : gross - discount + taxAmount,
      });
    }
    return lines;
  }

  private static totals(invoice: any, lines: any[], counter: boolean, roundOffEnabled: boolean) {
    const order = invoice.order;
    const lineDiscount = (rows: any[]) => rows.reduce((s, l) => s + r2(r2(l.price * l.quantity) * l.discountPct / 100), 0);
    // A discount given on the whole bill, and delivery charges, stay as they were.
    const billDiscount = r2(order.discountAmount - lineDiscount(order.orderItems));
    const extra = counter ? 0 : Math.max(0, r2(invoice.finalAmount - invoice.roundOff - (order.subTotal + order.taxAmount - order.discountAmount)));
    const subTotal = r2(lines.reduce((s, l) => s + l.gross, 0));
    const taxAmount = r2(lines.reduce((s, l) => s + l.taxAmount, 0));
    const discountAmount = r2(Math.max(0, Math.min(lineDiscount(lines) + (Math.abs(billDiscount) > 0.05 ? billDiscount : 0), subTotal + taxAmount)));
    const exact = r2(subTotal + taxAmount - discountAmount + extra);
    // Counter bills round up to the rupee, sale invoices to the nearest one.
    const finalAmount = counter ? Math.ceil(exact) : roundOffEnabled ? Math.round(exact) : exact;
    return { subTotal, taxAmount, discountAmount, finalAmount, roundOff: counter ? invoice.roundOff : r2(finalAmount - exact) };
  }

  private static async stockItem(tx: any, product: any, franchiseId: string) {
    return product.sku ? tx.inventoryItem.findFirst({ where: { sku: product.sku, ...(await scopeWhere(tx, franchiseId)) } }) : null;
  }

  private static async saveLines(tx: any, order: any, lines: any[], user: Actor) {
    const deferred = await InvoiceFulfilmentService.isDeferred(tx, order.id);
    const removed = order.orderItems.filter((l: any) => !lines.some(n => n.id === l.id));

    if (deferred) {
      // Stock leaves on dispatch: what already left stays billed, the rest is free to change.
      const gone = await dispatchedByLine(tx, order.id);
      for (const l of removed) if ((gone.get(l.id) || 0) > EPS) throw new AppError(`${gone.get(l.id)} of "${l.product?.name}" was already dispatched, so it cannot be removed. Cancel the dispatch first.`, 409);
      for (const l of lines) if (l.old && l.quantity < (gone.get(l.id) || 0) - EPS) throw new AppError(`${gone.get(l.id)} of "${l.product.name}" was already dispatched, so the quantity cannot be lower.`, 409);
      for (const l of lines) {
        if (!l.old?.inventoryBatchId || l.quantity <= l.old.quantity + EPS) continue;
        const { lots } = await InvoiceFulfilmentService.options(tx, { productId: l.product.id, quantity: l.quantity, unit: l.unit, franchiseId: order.franchiseId }, false);
        const free = (lots as any[]).find(x => x.id === l.old.inventoryBatchId)?.availableQty || 0;
        const total = free + (gone.get(l.id) || 0);
        if (l.quantity > total + EPS) throw new AppError(`Lot ${l.old.lotNumber || ''} of "${l.product.name}" has only ${total}. Add the extra quantity as a new line.`, 409);
      }
    }

    // Stock left with the bill: put back and issue again only the products whose quantity changed.
    const touched = new Map<string, any>();
    if (!deferred) {
      for (const l of lines) if (!l.old || Math.abs(l.old.quantity - l.quantity) > EPS) touched.set(l.product.id, l);
      for (const l of removed) touched.set(l.productId, { product: l.product, stockItem: await this.stockItem(tx, l.product, order.franchiseId) });
      const stockItems = [...touched.values()].map(t => {
        if (!t.stockItem) throw new AppError(`"${t.product?.name}" has no stock item, so its quantity cannot be changed here.`, 409);
        return t.stockItem;
      }).sort((a, b) => a.id.localeCompare(b.id));
      for (const item of stockItems) {
        await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE id = ${item.id} FOR UPDATE`;
        await this.putBack(tx, order, item, user);
      }
    }

    if (removed.length) await tx.orderItem.deleteMany({ where: { id: { in: removed.map((l: any) => l.id) } } });
    for (const l of lines) {
      const data = { quantity: l.quantity, discountPct: l.discountPct, taxAmount: l.taxAmount, totalAmount: l.totalAmount };
      if (l.old) { if (l.changed) await tx.orderItem.update({ where: { id: l.id }, data }); }
      else await tx.orderItem.create({ data: { id: l.id, orderId: order.id, productId: l.product.id, unit: l.unit, price: l.price, ...data, ...(deferred ? { totalCost: 0 } : {}) } });
    }

    if (deferred) {
      const { status } = await InvoiceFulfilmentService.state(tx, order.id);
      await tx.order.update({ where: { id: order.id }, data: { inventory_deducted: status === 'FULFILLED' } });
      return;
    }
    for (const l of lines) if (touched.has(l.product.id)) await this.issue(tx, order, l);
  }

  /** Undoes this invoice's issue of one stock item, into the lots it came from. */
  private static async putBack(tx: any, order: any, item: any, user: Actor) {
    const where = { referenceType: 'ORDER', referenceId: order.id, movementType: 'SALES_OUT', itemId: item.id };
    const issued = await tx.stockMovement.findMany({ where, orderBy: { createdAt: 'asc' } });
    for (const m of issued) {
      const qty = Math.abs(m.baseQty ?? m.quantity);
      const allocation = Array.isArray(m.consumptionBreakdown) && m.consumptionBreakdown.length
        ? (m.consumptionBreakdown as any[]).map(c => ({ batchId: c.batchId || null, qty: Number(c.qty) || 0, unitCost: Number(c.unitCost) || 0 }))
        : m.batchId ? [{ batchId: m.batchId, qty, unitCost: m.unitCost || 0 }] : [];
      const rest = qty - allocation.reduce((s, a) => s + a.qty, 0);
      if (rest > EPS) allocation.push({ batchId: null, qty: rest, unitCost: m.unitCost || 0 });
      await InventoryService.restoreToBatches(tx, {
        itemId: item.id, allocation, movementType: 'SALES_RETURN_IN', referenceType: EDITED, referenceId: order.id,
        note: `Invoice ${order.invoiceNum} edited`, userId: user.userId, warehouseId: m.warehouseId,
      });
    }
    // The undone issue is no longer this invoice's: cancelling, returns and
    // recalls read its ORDER movements and must see only the current ones.
    await tx.stockMovement.updateMany({ where: { id: { in: issued.map((m: any) => m.id) } }, data: { referenceType: EDITED } });
  }

  private static async issue(tx: any, order: any, line: any) {
    const item = await tx.inventoryItem.findUnique({ where: { id: line.stockItem.id } });
    const { requiredBaseQty, unitId } = await InventoryService.convertUnitToBase(item.id, line.unit || 'NONE', line.quantity, tx);
    const held = (await tx.inventoryReservationAllocation.aggregate({ where: { inventoryItemId: item.id, reservation: { status: 'ACTIVE' } }, _sum: { reservedQty: true, consumedQty: true, releasedQty: true } }))._sum;
    const blocked = (await tx.inventoryBatch.aggregate({ where: { inventoryItemId: item.id, currentQty: { gt: 0 }, status: { in: ['BLOCKED', 'RETURNED', 'REJECTED', 'QC_HOLD', 'EXPIRED'] } }, _sum: { currentQty: true } }))._sum.currentQty || 0;
    const free = Math.max(0, item.currentStock - blocked - Math.max(0, (held.reservedQty || 0) - (held.consumedQty || 0) - (held.releasedQty || 0)));
    if (free < requiredBaseQty - EPS) throw new AppError(`Not enough stock of "${line.product.name}": ${free} available, ${requiredBaseQty} needed.`, 409);
    const lotId = line.old?.inventoryBatchId;
    const precalculatedFifo = lotId ? await InventoryService.depleteLot(tx, item.id, lotId, requiredBaseQty) : undefined;
    const { fifo } = await InventoryService.recordMovement(tx, {
      itemId: item.id, type: 'SALES_OUT', quantity: -line.quantity, baseQty: -requiredBaseQty, transactionUnit: unitId,
      referenceType: 'ORDER', referenceId: order.id, note: `Invoice ${order.invoiceNum} edited: ${line.quantity} x ${line.product.name}`, precalculatedFifo,
    });
    const totalCost = (fifo?.totalCost || 0) + Math.max(0, requiredBaseQty - (fifo?.consumedFromBatches || 0)) * (item.costPrice || 0);
    await tx.orderItem.update({ where: { id: line.id }, data: { totalCost, unitCost: totalCost / line.quantity } });
  }
}
