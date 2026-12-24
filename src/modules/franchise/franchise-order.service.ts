import { announceFranchisePayment, FranchisePaymentStep } from './franchise-payment-notice';
import { resolveSkuPriceMaster } from '../../utils/sku-pricing';
import { resolveSellingPrice, resolvePartyChannel, assertChannelPrice } from '../../utils/selling-price.util';
import { assertBillablePrice } from '../../utils/selling-price.util';
import prisma from '../../lib/prisma';
import { FranchiseOrderStatus, FranchiseOrderType, FranchiseOrderFulfillment, PaymentType, ProductType, LedgerType, FranchiseLedgerRefType } from '@prisma/client';
import { InventoryReservationService } from '../inventory/inventory-reservation.service';
import { FinanceService } from '../finance/finance.service';
import { AccountService } from '../finance/account.service';
import { InventoryService } from '../inventory/inventory.service';
import { FranchiseService } from './franchise.service';
import SocketService from '../../lib/socket';
import { AppError } from '../../middleware/error.middleware';
import { writeAuditLog } from '../../lib/audit-log';
import { documentIdForSubmission } from '../../utils/submission-key.util';
import { operationAccount } from '../finance/operation-accounts';
import { requirePositiveAmount } from '../../utils/ownership.util';
import { activeInvoiceForOrder, franchiseOrderPaidAmount, postFranchiseLedger, syncFranchiseOrderPaid } from './franchise-order-billing';

function generateOrderNumber(): string {
  const ts = Date.now().toString(36).toUpperCase();
  const rnd = Math.random().toString(36).substring(2, 6).toUpperCase();
  return `FO-${ts}-${rnd}`;
}

// Kept as a thin wrapper (rather than inlining FranchiseService calls at
// every call site) so both existing callers below — one treats "no HQ" as a
// soft no-op, the other throws a specific user-facing message — keep working
// unchanged while sharing one detection mechanism (Franchise.isHQ).
async function getHqFranchise(tx: any) {
  return FranchiseService.getHqFranchiseOrNull(tx);
}

async function findHqStockItem(tx: any, hqId: string | null | undefined, product: { sku?: string | null; name: string }) {
  const scopeFilter = hqId
    ? { OR: [{ franchiseId: hqId }, { franchiseId: null }] }
    : { franchiseId: null };

  if (product.sku) {
    return tx.inventoryItem.findFirst({
      where: {
        AND: [
          scopeFilter,
          { sku: { equals: product.sku, mode: 'insensitive' } }
        ]
      }
    });
  }

  // Legacy fallback for products without a SKU only
  return tx.inventoryItem.findFirst({
    where: {
      AND: [
        scopeFilter,
        { name: { equals: product.name, mode: 'insensitive' } }
      ]
    }
  });
}

// Decides whether an order can be pulled straight from HQ's finished-goods stock,
// or needs to go through production based on orderType (STOCK vs REQUEST) and live HQ inventory.
async function computeFulfillment(tx: any, orderId: string) {
  const fullOrder = await tx.franchiseOrder.findUnique({
    where: { id: orderId },
    include: {
      items: {
        include: {
          product: {
            include: { recipe: { include: { recipeItems: { include: { inventoryItem: true } } } } }
          }
        }
      }
    }
  });

  if (!fullOrder) {
    return { fulfillmentPath: FranchiseOrderFulfillment.STOCK, materialsReady: true, materialsShortfall: null };
  }

  // FLOW 1: Check Stock & Order -> strictly STOCK fulfillment (no production)
  if (fullOrder.orderType === FranchiseOrderType.STOCK) {
    return { fulfillmentPath: FranchiseOrderFulfillment.STOCK, materialsReady: true, materialsShortfall: null };
  }

  const hq = await FranchiseService.getHqFranchiseOrNull(tx);
  const hqId = hq?.id || null;

  const shortfalls: Array<{
    product: string;
    neededFromProduction: number;
    recipeConfigured: boolean;
    materials: Array<{ name: string; unit: string; required: number; available: number; shortBy: number }>;
  }> = [];

  for (const item of fullOrder.items) {
    const product = item.product;
    const requestedQty = Number(item.quantity || 0);

    // Look up HQ finished good stock for this product
    const hqItem = await findHqStockItem(tx, hqId, product);
    const availableHqStock = Math.max(0, Number(hqItem?.currentStock || 0));

    const neededFromProduction = Math.max(0, requestedQty - availableHqStock);

    if (neededFromProduction <= 0) {
      // Line item is fully covered by existing HQ finished goods stock!
      continue;
    }

    const recipe = product.recipe;
    if (!recipe || !recipe.recipeItems || recipe.recipeItems.length === 0) {
      shortfalls.push({
        product: product.name,
        neededFromProduction,
        recipeConfigured: false,
        materials: []
      });
      continue;
    }

    const materials = recipe.recipeItems.map((ri: any) => {
      const required = Math.round((ri.quantityRequired / (recipe.yieldQty || 1)) * neededFromProduction * 100) / 100;
      const availableQty = ri.inventoryItem?.currentStock || 0;
      return {
        name: ri.inventoryItem?.name || 'Raw Material',
        unit: ri.unit,
        required,
        available: availableQty,
        shortBy: Math.max(0, Math.round((required - availableQty) * 100) / 100),
      };
    });

    shortfalls.push({
      product: product.name,
      neededFromProduction,
      recipeConfigured: true,
      materials
    });
  }

  if (shortfalls.length === 0) {
    return { fulfillmentPath: FranchiseOrderFulfillment.STOCK, materialsReady: true, materialsShortfall: null };
  }

  const materialsReady = shortfalls.every(s => s.recipeConfigured && s.materials.every(m => m.shortBy <= 0));
  return { fulfillmentPath: FranchiseOrderFulfillment.PRODUCTION, materialsReady, materialsShortfall: shortfalls };
}

function computeFulfillmentForOrderSync(order: any, hqInventoryMap: { bySku: Map<string, any>; byName: Map<string, any> }) {
  if (order.orderType === FranchiseOrderType.STOCK) {
    return { fulfillmentPath: FranchiseOrderFulfillment.STOCK, materialsReady: true, materialsShortfall: null };
  }

  const shortfalls: Array<{
    product: string;
    neededFromProduction: number;
    recipeConfigured: boolean;
    materials: Array<{ name: string; unit: string; required: number; available: number; shortBy: number }>;
  }> = [];

  for (const item of (order.items || [])) {
    const product = item.product;
    if (!product) continue;
    const requestedQty = Number(item.quantity || 0);

    const hqItem = product.sku
      ? hqInventoryMap.bySku.get(product.sku.toUpperCase())
      : hqInventoryMap.byName.get(product.name.toUpperCase());

    const availableHqStock = Math.max(0, Number(hqItem?.currentStock || 0));
    const neededFromProduction = Math.max(0, requestedQty - availableHqStock);

    if (neededFromProduction <= 0) {
      continue;
    }

    const recipe = product.recipe;
    if (!recipe || !recipe.recipeItems || recipe.recipeItems.length === 0) {
      shortfalls.push({
        product: product.name,
        neededFromProduction,
        recipeConfigured: false,
        materials: []
      });
      continue;
    }

    const materials = recipe.recipeItems.map((ri: any) => {
      const required = Math.round((ri.quantityRequired / (recipe.yieldQty || 1)) * neededFromProduction * 100) / 100;
      const availableQty = ri.inventoryItem?.currentStock || 0;
      return {
        name: ri.inventoryItem?.name || 'Raw Material',
        unit: ri.unit,
        required,
        available: availableQty,
        shortBy: Math.max(0, Math.round((required - availableQty) * 100) / 100),
      };
    });

    shortfalls.push({
      product: product.name,
      neededFromProduction,
      recipeConfigured: true,
      materials
    });
  }

  if (shortfalls.length === 0) {
    return { fulfillmentPath: FranchiseOrderFulfillment.STOCK, materialsReady: true, materialsShortfall: null };
  }

  const materialsReady = shortfalls.every(s => s.recipeConfigured && s.materials.every(m => m.shortBy <= 0));
  return { fulfillmentPath: FranchiseOrderFulfillment.PRODUCTION, materialsReady, materialsShortfall: shortfalls };
}

// ─── Franchise-order lifecycle rules (audit C-03) ───────────────────────────
// The only legal moves. Anything else — skipping a step, moving backwards,
// repeating a state, cancelling after dispatch — is rejected.
export const FRANCHISE_ORDER_TRANSITIONS: Record<FranchiseOrderStatus, FranchiseOrderStatus[]> = {
  PENDING: [FranchiseOrderStatus.APPROVED, FranchiseOrderStatus.CANCELLED],
  APPROVED: [FranchiseOrderStatus.IN_PRODUCTION, FranchiseOrderStatus.DISPATCHED, FranchiseOrderStatus.CANCELLED],
  IN_PRODUCTION: [FranchiseOrderStatus.DISPATCHED, FranchiseOrderStatus.CANCELLED],
  DISPATCHED: [FranchiseOrderStatus.DELIVERED],
  DELIVERED: [],
  CANCELLED: [],
};

/**
 * Explicit HQ identity for trusted server-side callers (maintenance scripts,
 * test harnesses). HTTP requests never use this — the controller always passes
 * the authenticated user. Transition rules still apply, and the audit log
 * records the actor as SYSTEM.
 */
export const INTERNAL_HQ_ACTOR = Object.freeze({ userId: 'SYSTEM', role: 'SUPER_ADMIN', franchiseId: null, label: 'system' });

// What a franchise admin may do on its OWN order. Everything else is HQ-only.
const FRANCHISE_ADMIN_TRANSITIONS = new Set<string>([
  `${FranchiseOrderStatus.PENDING}->${FranchiseOrderStatus.CANCELLED}`,
  `${FranchiseOrderStatus.DISPATCHED}->${FranchiseOrderStatus.DELIVERED}`,
]);

export function assertFranchiseOrderTransition(
  order: { status: FranchiseOrderStatus; franchiseId: string },
  next: FranchiseOrderStatus,
  actor: { role?: string; franchiseId?: string | null }
) {
  const from = order.status;
  if (from === next) {
    throw new AppError(`Order is already ${from}.`, 409);
  }
  if (!(FRANCHISE_ORDER_TRANSITIONS[from] || []).includes(next)) {
    if (next === FranchiseOrderStatus.CANCELLED && (from === FranchiseOrderStatus.DISPATCHED || from === FranchiseOrderStatus.DELIVERED)) {
      throw new AppError(`A ${from} order cannot be cancelled. Use Sales Returns to take back dispatched goods.`, 409);
    }
    throw new AppError(`A franchise order cannot move from ${from} to ${next}.`, 409);
  }
  if (actor.role === 'SUPER_ADMIN') return;
  if (actor.role !== 'FRANCHISE_ADMIN' || !actor.franchiseId || actor.franchiseId !== order.franchiseId) {
    throw new AppError('Forbidden: you can only act on your own franchise\'s orders.', 403);
  }
  if (!FRANCHISE_ADMIN_TRANSITIONS.has(`${from}->${next}`)) {
    throw new AppError(`Forbidden: only HQ can move an order from ${from} to ${next}.`, 403);
  }
}

// The branch's own record of a product: HQ's unit, tax rate, HSN and selling
// prices, with the price the branch paid as its cost. A record an earlier
// receipt created without those (no HSN, no selling price) is completed here;
// values the branch set itself are never replaced.
export async function branchStockItem(tx: any, franchiseId: string, product: any, hqItem: any, paidPrice: number) {
  // Match by SKU alone when the product has one (name matching collapsed
  // distinct weight variants onto one row).
  const existing = product.sku
    ? await tx.inventoryItem.findFirst({ where: { franchiseId, sku: { equals: product.sku, mode: 'insensitive' } } })
    : await tx.inventoryItem.findFirst({ where: { franchiseId, name: { equals: product.name, mode: 'insensitive' } } });

  const prices = ['basePrice', 'customerPrice', 'dealerPrice', 'franchisePrice', 'mrp'] as const;
  if (existing) {
    const missing: Record<string, unknown> = {};
    if (hqItem) {
      if (!existing.hsnCode && hqItem.hsnCode) missing.hsnCode = hqItem.hsnCode;
      if (!existing.hsnCode && !(existing.customerPrice > 0)) missing.gstRate = hqItem.gstRate;
      for (const key of prices) if (!(Number(existing[key]) > 0) && Number(hqItem[key]) > 0) missing[key] = hqItem[key];
    }
    return Object.keys(missing).length ? tx.inventoryItem.update({ where: { id: existing.id }, data: missing }) : existing;
  }

  return tx.inventoryItem.create({
    data: {
      name: product.name,
      sku: product.sku || `SKU-${Math.random().toString(36).substring(2, 7).toUpperCase()}`,
      category: 'FINISHED_GOOD',
      currentStock: 0,
      unit: hqItem?.unit || 'PC',
      baseUnitId: hqItem?.baseUnitId || null,
      franchiseId,
      basePrice: hqItem?.basePrice || product.basePrice,
      costPrice: paidPrice,
      gstRate: hqItem?.gstRate ?? product.taxPercent ?? 5,
      hsnCode: hqItem?.hsnCode || null,
      customerPrice: hqItem?.customerPrice || 0,
      dealerPrice: hqItem?.dealerPrice || 0,
      franchisePrice: hqItem?.franchisePrice || 0,
      mrp: hqItem?.mrp ?? null,
      isActive: true
    }
  });
}

// Receipt at the franchise: credit its stock from the lots HQ dispatched
// (reservation allocations), falling back to the order price for any
// untracked remainder. The lots keep HQ's batch number, dates and expiry and
// land in the branch's own warehouse. Runs inside updateStatus's locked
// transaction.
async function creditFranchiseStockOnDelivery(tx: any, order: { id: string; franchiseId: string; orderNumber: string }, hq: any) {
  const fullOrder = await tx.franchiseOrder.findUniqueOrThrow({
    where: { id: order.id },
    include: { items: { include: { product: true } }, franchise: { select: { primaryWarehouseId: true } } },
  });
  const warehouseId = fullOrder.franchise.primaryWarehouseId || undefined;

  const reservation = await tx.inventoryReservation.findUnique({
    where: { franchiseOrderId: order.id },
    include: { allocations: { include: { inventoryBatch: { include: { productBatch: { select: { expiryDate: true, mfgDate: true } } } } } } }
  });

  for (const item of fullOrder.items) {
    if (item.productType !== ProductType.FINISHED_GOOD || !(item.quantity > 0)) continue;
    const hqItem = await findHqStockItem(tx, hq?.id || null, item.product);
    const branchItem = await branchStockItem(tx, order.franchiseId, item.product, hqItem, item.unitPrice);

    const receive = async (quantity: number, lot: { unitCost: number; batchNumber: string; lotNumber?: string; mfgDate?: Date | null; expDate?: Date | null }) => {
      await InventoryService.recordMovement(tx, {
        itemId: branchItem.id,
        type: 'TRANSFER_IN',
        quantity,
        referenceType: 'FRANCHISE_ORDER',
        referenceId: order.id,
        warehouseId,
        note: `Received from HQ dispatch (Order ${fullOrder.orderNumber} Batch ${lot.batchNumber})`,
        receiveAtCost: lot
      });
      await tx.productBatch.create({
        data: {
          productId: item.productId,
          franchiseId: order.franchiseId,
          quantity,
          batchCode: lot.batchNumber,
          warehouseId: warehouseId || null,
          ...(lot.mfgDate ? { mfgDate: lot.mfgDate } : {}),
          expiryDate: lot.expDate || null,
        }
      });
    };

    let received = 0;
    for (const alloc of hqItem ? reservation?.allocations || [] : []) {
      if (alloc.inventoryItemId !== hqItem.id || !(alloc.consumedQty > 0)) continue;
      if (received >= item.quantity) break;
      const lot = alloc.inventoryBatch;
      const quantity = Math.min(alloc.consumedQty, item.quantity - received);
      await receive(quantity, {
        unitCost: lot.unitCost || item.unitPrice,
        batchNumber: lot.batchNumber,
        lotNumber: lot.lotNumber || undefined,
        mfgDate: lot.mfgDate || lot.productBatch?.mfgDate,
        expDate: lot.expDate || lot.productBatch?.expiryDate,
      });
      received += quantity;
    }
    // Stock HQ never tracked by lot: its expiry is unknown, so none is invented.
    if (item.quantity - received > 0.0001) {
      await receive(item.quantity - received, { unitCost: item.unitPrice, batchNumber: `FO-${fullOrder.orderNumber}` });
    }
  }
}

// Money HQ took directly on a franchise order's invoice (Payment In), as
// opposed to the branch paying on the order.
const HQ_RECEIPTS = {
  payments: { where: { status: 'PAID', isCancelled: false }, select: { paidAmount: true } },
  allocations: { where: { payment: { status: 'PAID', isCancelled: false, invoiceId: null } }, select: { amount: true } },
};
const receivedByHq = (invoice: { payments: Array<{ paidAmount: number }>; allocations: Array<{ amount: number }> }) =>
  invoice.payments.reduce((sum, p) => sum + p.paidAmount, 0) + invoice.allocations.reduce((sum, a) => sum + a.amount, 0);

class OrderQuote extends Error {
  constructor(readonly total: number) { super('quote'); Object.setPrototypeOf(this, new.target.prototype); }
}

export class FranchiseOrderService {
  // ─── Create Order ──────────────────────────────────────────────────────────
  static async createOrder(data: {
    franchiseId: string;
    orderType?: FranchiseOrderType;
    paymentType?: PaymentType;
    expectedDispatchDate?: string;
    priority?: string;
    notes?: string;
    items: Array<{ productId: string; quantity: number }>;
    /** One key per submit; repeating it returns the order already placed. */
    idempotencyKey?: string;
    userId?: string;
  }) {
    const submissionId = documentIdForSubmission('FRANCHISE_ORDER', data.userId, data.idempotencyKey);
    const findSubmitted = async () => submissionId
      ? prisma.franchiseOrder.findUnique({ where: { id: submissionId }, include: { items: { include: { product: true } }, franchise: true } })
      : null;
    const submitted = await findSubmitted();
    if (submitted) return submitted;
    try {
      return await this.placeOrder(data, submissionId);
    } catch (error) {
      // A parallel copy of this same submit may have won; return its order.
      const winner = await findSubmitted();
      if (winner) return winner;
      throw error;
    }
  }

  /** What an order would cost, from the server's own prices. Nothing is saved. */
  static async quoteOrder(data: Parameters<typeof FranchiseOrderService.createOrder>[0]): Promise<number> {
    try {
      await this.placeOrder(data, undefined, true);
    } catch (error) {
      if (error instanceof OrderQuote) return error.total;
      throw error;
    }
    throw new Error('Could not work out the order total.');
  }

  /**
   * Money the branch paid HQ through Razorpay. It is already in HQ's hands, so
   * there is nothing for HQ to confirm and no branch account to take it from.
   */
  static async recordOnlinePayment(tx: any, id: string, payment: { onlinePaymentId: string; amount: number; reference: string; paidBy?: string | null }) {
    await tx.$queryRaw`SELECT id FROM "FranchiseOrder" WHERE id = ${id} FOR UPDATE`;
    const order = await tx.franchiseOrder.findUnique({ where: { id }, include: { franchise: true } });
    if (!order) throw new AppError('Order not found', 404);
    if (order.status === FranchiseOrderStatus.CANCELLED) throw new AppError('The order was cancelled before the payment came.', 409);
    const paid = await franchiseOrderPaidAmount(tx, order, (await activeInvoiceForOrder(tx, id))?.id);
    const due = Number((order.totalAmount - paid).toFixed(2));
    if (payment.amount > due + 0.009) throw new AppError(`Only ₹${Math.max(0, due)} is due on order ${order.orderNumber}, but ₹${payment.amount} was paid.`, 409);
    const account = await operationAccount('ONLINE', null, tx);
    if (!account) throw new AppError('HQ is not set up.', 409);
    await AccountService.adjustBalance(tx, account.id, payment.amount, 'INFLOW');
    await tx.payment.create({
      data: {
        idempotencyKey: `rzp:${payment.onlinePaymentId}`, paidAmount: payment.amount, flow: 'IN', status: 'SUCCESS',
        accountId: account.id, paymentMode: 'ONLINE', sourceModule: 'FRANCHISE', linkedDocType: 'INVOICE',
        linkedDocId: order.orderNumber, entityType: 'FRANCHISE', entityId: order.franchiseId,
        transactionRef: payment.reference, createdBy: payment.paidBy || 'FRANCHISE_USER', approvedBy: 'RAZORPAY',
      },
    });
    await postFranchiseLedger(tx, {
      franchiseId: order.franchiseId, change: -payment.amount, referenceType: FranchiseLedgerRefType.PAYMENT, referenceId: order.orderNumber,
      note: `Online payment ${payment.reference} for order ${order.orderNumber}`,
    });
    await syncFranchiseOrderPaid(tx, id);
    return order;
  }

  private static async placeOrder(data: Parameters<typeof FranchiseOrderService.createOrder>[0], submissionId?: string, quoteOnly = false) {
    const orderType = data.orderType ?? FranchiseOrderType.REQUEST;
    return prisma.$transaction(async tx => {
      // Load products to validate and price them
      const productIds = data.items.map(i => i.productId);
      const products = await tx.product.findMany({
        where: { id: { in: productIds }, isActive: true },
      });

      if (products.length !== productIds.length) {
        throw new Error('One or more products not found or inactive');
      }

      const orderItems: Array<{
        productId: string;
        quantity: number;
        unitPrice: number;
        totalAmount: number;
        productType: ProductType;
      }> = [];
      let lineTax = 0;
      const priceChannel = await resolvePartyChannel(tx, 'FRANCHISE', data.franchiseId);

      for (const reqItem of data.items) {
        const product = products.find(p => p.id === reqItem.productId)!;
        requirePositiveAmount(reqItem.quantity, `Quantity of "${product.name}"`);
        if (!Number.isInteger(Number(reqItem.quantity))) throw new AppError(`Quantity of "${product.name}" must be a whole number of packs.`, 400);

        // FINISHED_GOOD under a STOCK order → check available stock from InventoryItem at HQ.
        // REQUEST orders (Make to Order) skip this check entirely: the franchise is asking
        // HQ to fulfill regardless of current availability, and HQ decides how/when to produce it.
        if (product.productType === ProductType.FINISHED_GOOD && orderType === FranchiseOrderType.STOCK) {
          console.log(`🔍 [OrderSync] Starting validation for: ${product.name}`);

          const hq = await getHqFranchise(tx);
          if (!hq) {
            console.error("❌ [OrderSync] Headquarters NOT FOUND in database!");
            throw new Error("Headquarters stock repository not found. Please contact administrator.");
          }

          const invItem = await findHqStockItem(tx, hq.id, product);
          const availableStock = invItem?.currentStock || 0;
          console.log(`📦 [OrderSync] Product: ${product.name} | HQ Found: ${hq.name} | Inv Match: ${invItem?.name || 'NONE'} | Stock: ${availableStock}`);

          if (availableStock < reqItem.quantity) {
            throw new Error(
              `Only ${availableStock} units available in HQ warehouse for "${product.name}". Please reduce quantity or place this as a Request / Make to Order instead.`
            );
          }
        }
        // MADE_TO_ORDER products, and any item on a REQUEST order → allowed without stock check

        const priceMaster = product.sku ? await resolveSkuPriceMaster(tx, product.sku) : null;
        const unitPrice = resolveSellingPrice(priceChannel, priceMaster, product) ?? 0;
        assertChannelPrice(priceChannel, unitPrice, product.name);
        assertBillablePrice(product, unitPrice);
        const totalAmount = unitPrice * reqItem.quantity;
        orderItems.push({
          productId: product.id,
          quantity: reqItem.quantity,
          unitPrice,
          totalAmount,
          productType: product.productType,
        });
        // Per-product tax rate (matches how POSService.checkout/the Counter
        // Billing frontend compute GST) instead of a flat 5% applied to the
        // whole order regardless of what's actually in it.
        lineTax += Number((totalAmount * (product.taxPercent / 100)).toFixed(2));
      }

      const subtotal    = orderItems.reduce((s, i) => s + i.totalAmount, 0);
      const taxAmount   = 0; // Excluded for Franchise Product Orders
      const delivery    = 0; // No delivery charge for Franchise Product Orders
      const grandTotal  = subtotal;
      if (quoteOnly) throw new OrderQuote(grandTotal);

      const order = await tx.franchiseOrder.create({
        data: {
          ...(submissionId ? { id: submissionId } : {}),
          orderNumber: generateOrderNumber(),
          franchiseId: data.franchiseId,
          orderType,
          paymentType: data.paymentType ?? PaymentType.CREDIT,
          subtotal,
          taxAmount: 0,
          deliveryCharges: 0,
          totalAmount: grandTotal,
          priority: data.priority ?? 'NORMAL',
          notes: data.notes,
          expectedDispatchDate: data.expectedDispatchDate
            ? new Date(data.expectedDispatchDate)
            : null,
          items: { create: orderItems },
        },
        include: {
          items: { include: { product: true } },
          franchise: true,
        },
      });

      // 3. Create Franchise Ledger Entry (DEBIT). The franchise row is locked so
      // two orders placed together both land in the outstanding balance (NO KEY:
      // a plain FOR UPDATE would deadlock with the orders' foreign-key locks).
      await tx.$queryRaw`SELECT id FROM "Franchise" WHERE id = ${data.franchiseId} FOR NO KEY UPDATE`;
      const currentFranchise = await tx.franchise.findUnique({ where: { id: data.franchiseId } });
      const newOutstanding = (currentFranchise?.outstandingAmount || 0) + grandTotal;

      await tx.franchiseLedger.create({
        data: {
          franchiseId: data.franchiseId,
          type: LedgerType.DEBIT,
          amount: grandTotal,
          balanceAfter: newOutstanding,
          referenceType: FranchiseLedgerRefType.ORDER,
          referenceId: order.orderNumber,
          note: `Order ${order.orderNumber} placed`,
        }
      });

      // 4. Update Franchise Balance
      await tx.franchise.update({
        where: { id: data.franchiseId },
        data: { outstandingAmount: newOutstanding }
      });

      // 5. Real-time Notification
      try {
        // An approved product request becomes an order: HQ already knows about it.
        SocketService.notify('new-franchise-order', order.franchiseId, { ...order, fromRequest: data.userId === 'product-request' });
      } catch (err) {
        console.error('[Socket] Failed to emit new-franchise-order', err);
      }

      const fulfillment = await computeFulfillment(tx, order.id);
      await tx.franchiseOrder.update({
        where: { id: order.id },
        data: {
          fulfillmentPath: fulfillment.fulfillmentPath,
          materialsReady: fulfillment.materialsReady,
          materialsShortfall: fulfillment.materialsShortfall as any,
        }
      });
      (order as any).fulfillmentPath = fulfillment.fulfillmentPath;
      (order as any).materialsReady = fulfillment.materialsReady;
      (order as any).materialsShortfall = fulfillment.materialsShortfall as any;

      return order;
    });
  }

  // ─── Get Orders ────────────────────────────────────────────────────────────
  static async getOrders(filters: { franchiseId?: string; status?: FranchiseOrderStatus; search?: string }) {
    const orders = await prisma.franchiseOrder.findMany({
      where: {
        ...(filters.franchiseId ? { franchiseId: filters.franchiseId } : {}),
        ...(filters.status ? { status: filters.status } : {}),
        ...(filters.search?.trim() ? { OR: [
          { orderNumber: { contains: filters.search.trim(), mode: 'insensitive' as const } },
          { franchise: { name: { contains: filters.search.trim(), mode: 'insensitive' as const } } },
          { franchise: { location: { contains: filters.search.trim(), mode: 'insensitive' as const } } },
        ] } : {}),
      },
      include: {
        items: {
          include: {
            product: {
              include: {
                recipe: {
                  include: {
                    recipeItems: {
                      include: {
                        inventoryItem: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
        franchise: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    if (orders.length === 0) return [];

    const hq = await FranchiseService.getHqFranchiseOrNull(prisma);
    const hqId = hq?.id || null;

    const hqInventory = await prisma.inventoryItem.findMany({
      where: {
        OR: hqId ? [{ franchiseId: hqId }, { franchiseId: null }] : [{ franchiseId: null }]
      }
    });

    const hqInventoryMap = {
      bySku: new Map<string, any>(),
      byName: new Map<string, any>()
    };

    for (const it of hqInventory) {
      if (it.sku) hqInventoryMap.bySku.set(it.sku.toUpperCase(), it);
      if (it.name) hqInventoryMap.byName.set(it.name.toUpperCase(), it);
    }

    const orderIds = orders.map(o => o.id);
    const orderNumbers = orders.map(o => o.orderNumber);

    const payments = await prisma.payment.findMany({
      where: {
        OR: [
          { linkedDocId: { in: orderNumbers } },
          { linkedDocId: { in: orderIds } },
        ],
        status: 'SUCCESS',
        isCancelled: false,
      },
      include: { account: true },
      orderBy: { createdAt: 'desc' }
    });

    const paymentsByOrder = new Map<string, any[]>();
    for (const p of payments) {
      if (p.linkedDocId) {
        const list = paymentsByOrder.get(p.linkedDocId) || [];
        list.push(p);
        paymentsByOrder.set(p.linkedDocId, list);
      }
    }

    const salesOrders = await prisma.order.findMany({
      where: {
        OR: [
          { sourceQuotationId: { in: orderIds } },
          { invoice: { notes: { in: orderNumbers.map(num => `Franchise Order Ref: ${num}`) } } },
        ],
        status: { not: 'CANCELLED' },
      },
      include: { invoice: { include: HQ_RECEIPTS } }
    });

    const invoiceByOrderId = new Map<string, { id: string; invoiceNum: string; status: string; finalAmount: number; hqReceipts: number }>();
    const invoiceByOrderNumber = new Map<string, { id: string; invoiceNum: string; status: string; finalAmount: number; hqReceipts: number }>();

    for (const so of salesOrders) {
      if (so.invoice) {
        const invData = {
          id: so.invoice.id,
          invoiceNum: so.invoiceNum,
          status: so.invoice.status,
          finalAmount: so.invoice.finalAmount,
          hqReceipts: receivedByHq(so.invoice),
        };
        if (so.sourceQuotationId) {
          invoiceByOrderId.set(so.sourceQuotationId, invData);
        }
        for (const oNum of orderNumbers) {
          if (so.invoice.notes?.includes(oNum)) {
            invoiceByOrderNumber.set(oNum, invData);
          }
        }
      }
    }

    return orders.map(order => {
      const inv = invoiceByOrderId.get(order.id) || invoiceByOrderNumber.get(order.orderNumber) || null;

      const orderPaymentsRaw = [
        ...(paymentsByOrder.get(order.orderNumber) || []),
        ...(paymentsByOrder.get(order.id) || []),
      ];
      const uniquePayments = Array.from(new Map(orderPaymentsRaw.map(p => [p.id, p])).values());
      const paidAmountSum = uniquePayments.reduce((sum, p) => sum + (p.paidAmount || 0), 0) + (inv?.hqReceipts || 0);
      const effectivePaidAmount = order.paymentStatus === 'PAID' ? Math.max(paidAmountSum, order.totalAmount) : paidAmountSum;
      const balanceDue = Math.max(0, Number((order.totalAmount - effectivePaidAmount).toFixed(2)));
      const effectivePaymentStatus = balanceDue <= 0.001 ? 'PAID' : (effectivePaidAmount > 0 ? 'PARTIAL' : order.paymentStatus);
      const hqReceived = paidAmountSum > 0 && uniquePayments.every(p => p.approvedBy !== null && p.approvedBy !== undefined && p.approvedBy !== '');
      const franchisePaid = paidAmountSum > 0;

      // Dynamically re-evaluate fulfillment readiness for active orders against live HQ inventory
      let fulfillment: {
        fulfillmentPath: FranchiseOrderFulfillment | null;
        materialsReady: boolean | null;
        materialsShortfall: any;
      } = {
        fulfillmentPath: order.fulfillmentPath,
        materialsReady: order.materialsReady,
        materialsShortfall: order.materialsShortfall,
      };

      if (order.status === FranchiseOrderStatus.PENDING || order.status === FranchiseOrderStatus.APPROVED) {
        fulfillment = computeFulfillmentForOrderSync(order, hqInventoryMap);
      }

      return {
        ...order,
        paymentStatus: effectivePaymentStatus,
        paidAmount: effectivePaidAmount,
        balanceDue,
        franchisePaid,
        hqReceived,
        payments: uniquePayments.map(p => ({
          id: p.id,
          paidAmount: p.paidAmount,
          paymentMode: p.paymentMode,
          transactionRef: p.transactionRef,
          createdAt: p.createdAt,
          createdBy: p.createdBy,
          approvedBy: p.approvedBy,
          accountName: p.account?.name || null
        })),
        ...fulfillment,
        hasInvoice: !!inv,
        invoice: inv,
        invoiceNum: inv?.invoiceNum || null,
        invoiceId: inv?.id || null,
      };
    });
  }

  static async getOrderById(id: string) {
    const order = await prisma.franchiseOrder.findUnique({
      where: { id },
      include: {
        items: {
          include: {
            product: {
              include: {
                recipe: {
                  include: {
                    recipeItems: {
                      include: {
                        inventoryItem: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
        franchise: true,
      },
    });
    if (!order) return null;

    const hq = await FranchiseService.getHqFranchiseOrNull(prisma);
    const hqId = hq?.id || null;

    const hqInventory = await prisma.inventoryItem.findMany({
      where: {
        OR: hqId ? [{ franchiseId: hqId }, { franchiseId: null }] : [{ franchiseId: null }]
      }
    });

    const hqInventoryMap = {
      bySku: new Map<string, any>(),
      byName: new Map<string, any>()
    };

    for (const it of hqInventory) {
      if (it.sku) hqInventoryMap.bySku.set(it.sku.toUpperCase(), it);
      if (it.name) hqInventoryMap.byName.set(it.name.toUpperCase(), it);
    }

    let fulfillment: {
      fulfillmentPath: FranchiseOrderFulfillment | null;
      materialsReady: boolean | null;
      materialsShortfall: any;
    } = {
      fulfillmentPath: order.fulfillmentPath,
      materialsReady: order.materialsReady,
      materialsShortfall: order.materialsShortfall,
    };

    if (order.status === FranchiseOrderStatus.PENDING || order.status === FranchiseOrderStatus.APPROVED) {
      fulfillment = computeFulfillmentForOrderSync(order, hqInventoryMap);
    }

    const salesOrder = await prisma.order.findFirst({
      where: {
        OR: [
          { sourceQuotationId: order.id },
          { invoice: { notes: { contains: order.orderNumber } } }
        ],
        status: { not: 'CANCELLED' },
      },
      include: { invoice: { include: HQ_RECEIPTS } }
    });

    const inv = salesOrder?.invoice ? {
      id: salesOrder.invoice.id,
      invoiceNum: salesOrder.invoiceNum,
      status: salesOrder.invoice.status,
      finalAmount: salesOrder.invoice.finalAmount,
      hqReceipts: receivedByHq(salesOrder.invoice),
    } : null;

    const payments = await prisma.payment.findMany({
      where: {
        OR: [
          { linkedDocId: order.orderNumber },
          { linkedDocId: order.id },
          { transactionRef: { contains: order.orderNumber } }
        ],
        status: 'SUCCESS',
        isCancelled: false,
      },
      include: { account: true },
      orderBy: { createdAt: 'desc' }
    });

    const uniquePayments = Array.from(new Map(payments.map(p => [p.id, p])).values());
    const paidAmountSum = uniquePayments.reduce((sum, p) => sum + (p.paidAmount || 0), 0) + (inv?.hqReceipts || 0);
    const effectivePaidAmount = order.paymentStatus === 'PAID' ? Math.max(paidAmountSum, order.totalAmount) : paidAmountSum;
    const balanceDue = Math.max(0, Number((order.totalAmount - effectivePaidAmount).toFixed(2)));
    const effectivePaymentStatus = balanceDue <= 0.001 ? 'PAID' : (effectivePaidAmount > 0 ? 'PARTIAL' : order.paymentStatus);
    const hqReceived = paidAmountSum > 0 && uniquePayments.every(p => p.approvedBy !== null && p.approvedBy !== undefined && p.approvedBy !== '');
    const franchisePaid = paidAmountSum > 0;

    return {
      ...order,
      paymentStatus: effectivePaymentStatus,
      paidAmount: effectivePaidAmount,
      balanceDue,
      franchisePaid,
      hqReceived,
      payments: uniquePayments.map(p => ({
        id: p.id,
        paidAmount: p.paidAmount,
        paymentMode: p.paymentMode,
        transactionRef: p.transactionRef,
        createdAt: p.createdAt,
        createdBy: p.createdBy,
        approvedBy: p.approvedBy,
        accountName: p.account?.name || null
      })),
      ...fulfillment,
      hasInvoice: !!inv,
      invoice: inv,
      invoiceNum: inv?.invoiceNum || null,
      invoiceId: inv?.id || null,
    };
  }

  // ─── Status Transitions ────────────────────────────────────────────────────
  /**
   * Franchise-order status change (audit C-03).
   *
   * Every transition runs in ONE transaction holding a row lock on the order,
   * is checked against FRANCHISE_ORDER_TRANSITIONS (no skipping, no going
   * back, no repeats) and against the caller's role:
   *   - FRANCHISE_ADMIN (own orders only): cancel a PENDING order, confirm
   *     receipt of a DISPATCHED order. Nothing else.
   *   - SUPER_ADMIN (HQ): approve, start production, dispatch, cancel before
   *     dispatch, and confirm receipt on the franchise's behalf.
   * Cancellation after dispatch is rejected: dispatched goods come back
   * through the Sales Returns flow (ReturnOrder.franchiseOrderId).
   */
  static async updateStatus(
    id: string,
    status: FranchiseOrderStatus,
    extra?: { actualDispatchDate?: string; notes?: string },
    actor?: { userId?: string; role?: string; franchiseId?: string | null; label?: string | null }
  ) {
    if (!Object.values(FranchiseOrderStatus).includes(status as any)) {
      throw new AppError(`Invalid franchise order status "${status}".`, 400);
    }
    if (!actor || !actor.role) throw new AppError('Unauthorized', 401);

    const updatedOrder = await prisma.$transaction(async tx => {
      const locked: any[] = await tx.$queryRaw`SELECT id FROM "FranchiseOrder" WHERE id = ${id} FOR UPDATE`;
      if (!locked.length) throw new AppError('Order not found', 404);
      const order = await tx.franchiseOrder.findUniqueOrThrow({ where: { id } });

      assertFranchiseOrderTransition(order, status, actor);

      const updateData: any = { status };
      const hq = await FranchiseService.getHqFranchiseOrNull(tx);

      if (status === FranchiseOrderStatus.APPROVED || status === FranchiseOrderStatus.IN_PRODUCTION) {
        // Decide the fulfillment path (stock vs. production) and, for
        // production, whether raw materials are on hand — under the lock.
        const fulfillment = await computeFulfillment(tx, id);
        updateData.fulfillmentPath = fulfillment.fulfillmentPath;
        updateData.materialsReady = fulfillment.materialsReady;
        updateData.materialsShortfall = fulfillment.materialsShortfall;

        if (status === FranchiseOrderStatus.IN_PRODUCTION && !fulfillment.materialsReady) {
          throw new AppError('Cannot start production: raw materials are insufficient (or no recipe is configured) for this order.', 409);
        }

        // Newly APPROVED and fulfilled from STOCK: reserve physical FIFO layers now.
        if (status === FranchiseOrderStatus.APPROVED && fulfillment.fulfillmentPath === FranchiseOrderFulfillment.STOCK) {
          const fullOrder = await tx.franchiseOrder.findUniqueOrThrow({ where: { id }, include: { items: { include: { product: true } } } });
          const itemsToReserve: { productId: string, inventoryItemId: string, quantity: number }[] = [];
          for (const item of fullOrder.items) {
            if (item.productType === ProductType.FINISHED_GOOD) {
              const invItem = await findHqStockItem(tx, hq?.id, item.product);
              if (!invItem) throw new AppError(`HQ Inventory item not found for product ${item.product.name}`, 409);
              itemsToReserve.push({ productId: item.product.id, inventoryItemId: invItem.id, quantity: item.quantity });
            }
          }
          if (itemsToReserve.length > 0) {
            await InventoryReservationService.reserveStock(tx, id, itemsToReserve);
          }
        }
      }

      if (status === FranchiseOrderStatus.CANCELLED) {
        // Money already paid on the order must be reversed first (payment
        // cancellation reverses the franchise ledger and both accounts).
        const paid = await tx.payment.aggregate({
          where: { OR: [{ linkedDocId: order.orderNumber }, { linkedDocId: order.id }], status: 'SUCCESS', isCancelled: false },
          _sum: { paidAmount: true }
        });
        if ((paid._sum.paidAmount || 0) > 0.009) {
          throw new AppError('This order has payments recorded against it. Cancel those payments before cancelling the order.', 409);
        }

        const invoice = await activeInvoiceForOrder(tx, id);
        if (invoice) {
          throw new AppError(`This order is billed on invoice ${invoice.invoiceNum}. Cancel that invoice before cancelling the order.`, 409);
        }

        await InventoryReservationService.releaseReservation(tx, id);

        // Reverse the receivable posted when the order was created
        // (FranchiseLedger ORDER debit + Franchise.outstandingAmount).
        // Its ORDER rows net to what the order still charges, including any
        // invoice that raised or lowered it.
        const rows = await tx.franchiseLedger.findMany({
          where: { franchiseId: order.franchiseId, referenceId: order.orderNumber, referenceType: { in: [FranchiseLedgerRefType.ORDER, FranchiseLedgerRefType.ADJUSTMENT] } },
          select: { type: true, amount: true }
        });
        const charged = rows.reduce((sum, row) => sum + (row.type === LedgerType.DEBIT ? row.amount : -row.amount), 0);
        await postFranchiseLedger(tx, {
          franchiseId: order.franchiseId, change: -charged, referenceType: FranchiseLedgerRefType.ADJUSTMENT, referenceId: order.orderNumber,
          note: `Order ${order.orderNumber} cancelled — reversal of order debit`,
        });

        const reason = typeof extra?.notes === 'string' ? extra.notes.trim().slice(0, 500) : '';
        if (reason) updateData.notes = order.notes ? `${order.notes}\nCancelled: ${reason}` : `Cancelled: ${reason}`;
      }

      if (status === FranchiseOrderStatus.DISPATCHED) {
        const actual = extra?.actualDispatchDate ? new Date(extra.actualDispatchDate) : new Date();
        if (isNaN(actual.getTime())) throw new AppError('Invalid actualDispatchDate.', 400);
        updateData.actualDispatchDate = actual;
        updateData.delayStatus = order.expectedDispatchDate && actual > order.expectedDispatchDate ? 'DELAYED' : 'ON_TIME';

        // Invoices raised before billing and dispatch were joined had already
        // taken the goods out of stock: put them back, so this dispatch is
        // the one and only issue.
        const billedOrder = await tx.order.findFirst({ where: { sourceQuotationId: id, status: { not: 'CANCELLED' } }, select: { id: true, invoiceNum: true } });
        if (billedOrder && await tx.stockMovement.count({ where: { referenceType: 'ORDER', referenceId: billedOrder.id, movementType: 'SALES_OUT' } })) {
          await FinanceService.restoreInvoiceStock(tx, billedOrder.id, billedOrder.invoiceNum, actor.userId || 'system', `Stock of invoice ${billedOrder.invoiceNum} moves with the dispatch of order ${order.orderNumber}`);
          await tx.order.update({ where: { id: billedOrder.id }, data: { inventory_deducted: true } });
        }

        // Deduct HQ batch stock for FINISHED_GOOD items (FIFO), from the
        // reservation made at approval (or one made now if none is active).
        const fullOrder = await tx.franchiseOrder.findUniqueOrThrow({ where: { id }, include: { items: true } });
        const existingReservation = await tx.inventoryReservation.findUnique({
          where: { franchiseOrderId: id },
          include: { allocations: true }
        });
        const hasActiveReservation = !!existingReservation && existingReservation.status === 'ACTIVE' && existingReservation.allocations.length > 0;

        if (!hasActiveReservation) {
          const itemsToReserve: { productId: string, inventoryItemId: string, quantity: number }[] = [];
          for (const item of fullOrder.items) {
            if (item.productType === ProductType.FINISHED_GOOD) {
              const product = await tx.product.findUnique({ where: { id: item.productId } });
              if (product) {
                const invItem = await findHqStockItem(tx, hq?.id, product);
                if (invItem) itemsToReserve.push({ productId: product.id, inventoryItemId: invItem.id, quantity: item.quantity });
              }
            }
          }
          if (itemsToReserve.length > 0) {
            await InventoryReservationService.reserveStock(tx, id, itemsToReserve);
          }
        }

        const fifoResultByItem = await InventoryReservationService.consumeReservation(tx, id);

        for (const item of fullOrder.items) {
          if (item.productType === ProductType.FINISHED_GOOD) {
            const product = await tx.product.findUnique({ where: { id: item.productId } });
            if (product) {
              const invItem = await findHqStockItem(tx, hq?.id, product);
              const precalculatedFifo = invItem ? fifoResultByItem.get(invItem.id) : undefined;
              await deductBatchStock(tx, item.productId, item.quantity, hq?.id, id, fullOrder.orderNumber, precalculatedFifo);
            }
          }
        }
      }

      if (status === FranchiseOrderStatus.DELIVERED) {
        await creditFranchiseStockOnDelivery(tx, order, hq);
      }

      const saved = await tx.franchiseOrder.update({
        where: { id },
        data: updateData,
        include: { items: { include: { product: true } }, franchise: true },
      });

      await writeAuditLog(tx, {
        module: 'FRANCHISE_ORDER',
        action: `STATUS_${status}`,
        recordId: id,
        oldValue: { status: order.status },
        newValue: { status, orderNumber: order.orderNumber, notes: extra?.notes || null },
        actor
      });

      return saved;
    });

    try {
      SocketService.notify('franchise-order-updated', updatedOrder.franchiseId, updatedOrder);
    } catch (err) {
      console.error('[Socket] Failed to emit franchise-order-updated', err);
    }
    return updatedOrder;
  }


  // ─── Payment ───────────────────────────────────────────────────────────
  static async recordPayment(id: string, amount?: number, accountId?: string, paidBy?: string, isHqAdmin: boolean = false, requestId?: string) {
    if (amount !== undefined && amount !== null) amount = requirePositiveAmount(amount, 'Payment amount');
    let notice: { step: FranchisePaymentStep; id: string; amount: number } | null = null;
    const paidOrder = await prisma.$transaction(async (tx) => {
      // One payment at a time per order: two clicks must not pay twice.
      await tx.$queryRaw`SELECT id FROM "FranchiseOrder" WHERE id = ${id} FOR UPDATE`;
      const order = await tx.franchiseOrder.findUnique({
        where: { id },
        include: { franchise: true }
      });
      if (!order) throw new AppError('Order not found', 404);
      if (order.status === FranchiseOrderStatus.CANCELLED) throw new AppError('A cancelled order cannot be paid.', 409);

      const key = requestId && !isHqAdmin ? `branch-pay:${id}:${requestId}` : undefined;
      if (key) {
        const prior = await tx.payment.findUnique({ where: { idempotencyKey: key } });
        if (prior) {
          if (prior.isCancelled || prior.accountId !== accountId || prior.paidAmount !== amount) {
            throw new AppError('Payment request has changed. Refresh the order.', 409);
          }
          return tx.franchiseOrder.findUniqueOrThrow({ where: { id }, include: { items: { include: { product: true } }, franchise: true } });
        }
      }

      const existingPayments = await tx.payment.findMany({
        where: {
          OR: [
            { linkedDocId: order.orderNumber },
            { linkedDocId: order.id }
          ],
          status: 'SUCCESS',
          isCancelled: false
        },
        include: { account: true }
      });

      const hq = await FranchiseService.getHqFranchiseOrNull(tx);

      if (isHqAdmin) {
        // ─── FLOW A: SUPER ADMIN / HQ CONFIRMS RECEIPT OF FRANCHISE'S EXISTING PAYMENT ───
        // Super Admin is NOT charging the franchise or recording a new franchise payment.
        // Super Admin is confirming receipt of funds that the franchise already paid into an HQ Account.
        if (existingPayments.length === 0) {
          throw new Error('Franchise payment not received yet. The franchise must pay the order amount first before HQ can mark payment as received.');
        }

        const unapprovedPayments = existingPayments.filter(p => !p.approvedBy);
        if (unapprovedPayments.length === 0) {
          throw new Error('Payment has already been confirmed and received by HQ.');
        }

        let hqAccount: any = null;
        if (accountId) {
          hqAccount = await tx.account.findUnique({ where: { id: accountId } });
          if (!hqAccount || (hqAccount.franchiseId && hqAccount.franchiseId !== hq?.id)) {
            throw new Error('Selected payment account was not found or does not belong to HQ.');
          }
        } else {
          hqAccount = await tx.account.findFirst({
            where: {
              OR: [{ franchiseId: hq?.id || null }, { franchiseId: null }],
              status: 'ACTIVE'
            },
            orderBy: [{ type: 'asc' }, { createdAt: 'asc' }]
          });
        }

        if (!hqAccount) {
          throw new Error('No active HQ Cash or Bank Account found. Please configure an HQ Account in Banking & Accounts first.');
        }

        if (hqAccount.status !== 'ACTIVE') {
          throw new Error(`The selected HQ account "${hqAccount.name}" is inactive. Please select an active account.`);
        }

        const totalAmountToReceive = unapprovedPayments.reduce((sum, p) => sum + p.paidAmount, 0);

        if (amount != null && Math.round(amount * 100) !== Math.round(totalAmountToReceive * 100)) {
          throw new AppError('Pending receipt amount changed. Refresh before confirming.', 409);
        }
        // Claim only still-pending payments. A concurrent cancellation must roll back this receipt.
        const claimed = await tx.payment.updateMany({
          where: { id: { in: unapprovedPayments.map(p => p.id) }, isCancelled: false, approvedBy: null },
          data: { approvedBy: paidBy || 'HQ_ADMIN' }
        });
        if (claimed.count !== unapprovedPayments.length) throw new AppError('Payments changed. Refresh before confirming.', 409);
        await AccountService.adjustBalance(tx, hqAccount.id, totalAmountToReceive, 'INFLOW');
        // Link each receipt to its source payment, never to the order or invoice a second time.
        await tx.payment.createMany({ data: unapprovedPayments.map(payment => ({
          accountId: hqAccount.id, paidAmount: payment.paidAmount, flow: 'IN' as const,
          status: 'PAID', sourceModule: 'TRANSFER' as const, linkedDocType: 'TRANSFER' as const,
          linkedDocId: payment.id, idempotencyKey: `hq-receipt:${payment.id}`,
          paymentMode: hqAccount.type === 'BANK' ? 'BANK_TRANSFER' as const : hqAccount.type === 'UPI' ? 'UPI' as const : 'CASH' as const,
          transactionRef: `HQ receipt for ${order.orderNumber}`, createdBy: paidBy || 'HQ_ADMIN'
        })) });

        notice = { step: 'RECEIVED', id: unapprovedPayments[0].id, amount: totalAmountToReceive };

        // 3. A part payment leaves the order part paid, confirmed or not.
        await syncFranchiseOrderPaid(tx, id);
        const updatedOrder = await tx.franchiseOrder.findUniqueOrThrow({
          where: { id },
          include: { items: { include: { product: true } }, franchise: true },
        });

        return updatedOrder;

      } else {
        // ─── FLOW B: FRANCHISE ADMIN PAYS HQ (SOURCE TRANSACTION FROM FRANCHISE ACCOUNT) ───
        // Counts money HQ took on this order's invoice as well.
        const alreadyPaid = await franchiseOrderPaidAmount(tx, order, (await activeInvoiceForOrder(tx, id))?.id);
        const balanceDue = Math.max(0, Number((order.totalAmount - alreadyPaid).toFixed(2)));

        if (balanceDue <= 0.001) {
          throw new AppError('This order has already been fully paid.', 409);
        }

        const requestedAmount = amount ?? balanceDue;
        if (requestedAmount > balanceDue + 0.001) throw new AppError('Order balance changed. Refresh before paying.', 409);
        const payAmount = Math.min(requestedAmount, balanceDue);
        if (!(payAmount > 0)) {
          throw new Error('Payment amount must be greater than zero.');
        }

        // 1. Resolve & Validate Franchise Payment Account
        let franchiseAcc: any = null;
        if (accountId) {
          franchiseAcc = await tx.account.findUnique({ where: { id: accountId } });
          if (!franchiseAcc || franchiseAcc.franchiseId !== order.franchiseId) {
            throw new Error('Selected payment account was not found or does not belong to your franchise.');
          }
        } else {
          franchiseAcc = await tx.account.findFirst({
            where: {
              franchiseId: order.franchiseId,
              status: 'ACTIVE'
            },
            orderBy: [{ type: 'asc' }, { createdAt: 'asc' }]
          });
        }

        if (!franchiseAcc) {
          throw new Error(
            `No active Bank or Cash Account found for ${order.franchise?.name || 'this franchise'}. Please configure a Bank Account in the Franchise section first.`
          );
        }

        if (franchiseAcc.status !== 'ACTIVE') {
          throw new Error(`The selected account "${franchiseAcc.name}" is inactive. Please select an active account.`);
        }

        // 2. Validate Franchise Account Balance
        if (franchiseAcc.balance < payAmount) {
          throw new Error(
            `Insufficient Franchise Account Balance in "${franchiseAcc.name}". Available: ₹${franchiseAcc.balance.toLocaleString('en-IN')}, Required: ₹${payAmount.toLocaleString('en-IN')}.`
          );
        }

        // 3. Debit Franchise Account (OUTFLOW)
        if (!(await AccountService.debitIfSufficient(tx, franchiseAcc.id, payAmount))) {
          throw new AppError(`Insufficient balance in "${franchiseAcc.name}".`, 409);
        }

        // 4. Record SINGLE Source Payment (approvedBy is null until HQ confirms receipt)
        const saved = await tx.payment.create({
          data: {
            idempotencyKey: key,
            paidAmount: payAmount,
            flow: 'OUT', // money leaves the franchise account (audit C-07)
            status: 'SUCCESS',
            accountId: franchiseAcc.id,
            paymentMode: (franchiseAcc.type === 'BANK' ? 'BANK_TRANSFER' : (franchiseAcc.type === 'UPI' ? 'UPI' : 'CASH')) as any,
            sourceModule: 'FRANCHISE',
            linkedDocType: 'INVOICE',
            linkedDocId: order.orderNumber,
            entityType: 'FRANCHISE',
            entityId: order.franchiseId,
            transactionRef: `Payment to HQ for order ${order.orderNumber} via ${franchiseAcc.name}`,
            createdBy: paidBy || 'FRANCHISE_USER',
            approvedBy: null // HQ has not confirmed receipt yet
          }
        });

        notice = { step: 'PAID', id: saved.id, amount: payAmount };

        // 5. The branch owes HQ that much less.
        await postFranchiseLedger(tx, {
          franchiseId: order.franchiseId, change: -payAmount, referenceType: FranchiseLedgerRefType.PAYMENT, referenceId: order.orderNumber,
          note: `Payment to HQ for order ${order.orderNumber} via ${franchiseAcc.name}`,
        });

        // 6. Paid status of the order, and of its invoice.
        await syncFranchiseOrderPaid(tx, id);
        const updatedOrder = await tx.franchiseOrder.findUniqueOrThrow({
          where: { id },
          include: { items: { include: { product: true } }, franchise: true },
        });

        return updatedOrder;
      }
    });
    const done = notice as { step: FranchisePaymentStep; id: string; amount: number } | null;
    if (done) await announceFranchisePayment(done.step, { id: done.id, franchiseId: paidOrder.franchiseId, amount: done.amount, number: paidOrder.orderNumber });
    return paidOrder;
  }
}

// FIFO batch deduction
async function deductBatchStock(tx: any, productId: string, quantityNeeded: number, hqId?: string, orderId?: string, orderNumber?: string, precalculatedFifo?: any) {
  if (precalculatedFifo && precalculatedFifo.consumptions && precalculatedFifo.consumptions.length > 0) {
    // Explicit synchronization contract: deduct exactly the same physical batches reserved by InventoryBatch
    for (const cons of precalculatedFifo.consumptions) {
      const invBatch = await tx.inventoryBatch.findUnique({ where: { id: cons.batchId } });
      if (invBatch && invBatch.productBatchId) {
        await tx.productBatch.update({
          where: { id: invBatch.productBatchId },
          data: { quantity: { decrement: cons.qty } },
        });
      }
    }
  } else {
    const batches = await tx.productBatch.findMany({
      where: {
        productId,
        ...(hqId ? { OR: [{ franchiseId: hqId }, { franchiseId: null }] } : {}),
        quantity: { gt: 0 },
        OR: [{ expiryDate: null }, { expiryDate: { gte: new Date() } }],
        // A batch under an active or completed recall must never be selected
        // as a FIFO source for a franchise dispatch, even though ProductBatch.
        // quantity itself is never decremented by recall (only InventoryBatch
        // status is). Batches with no recall row, or only a CANCELLED one,
        // remain eligible.
        AND: [{
          OR: [
            { recall: { is: null } },
            { recall: { status: { notIn: ['IN_PROGRESS', 'COMPLETED'] } } },
          ],
        }],
      },
      orderBy: { createdAt: 'asc' }, // FIFO
    });

    let remaining = quantityNeeded;
    for (const batch of batches) {
      if (remaining <= 0) break;
      const deduct = Math.min(batch.quantity, remaining);
      await tx.productBatch.update({
        where: { id: batch.id },
        data: { quantity: { decrement: deduct } },
      });
      remaining -= deduct;
    }
  }

  // Synchronize with Master InventoryItem at HQ
  const product = await tx.product.findUnique({ where: { id: productId } });
  if (product) {
    const hq = await FranchiseService.getHqFranchiseOrNull(tx);
    const invItem = await findHqStockItem(tx, hq?.id || null, product);

    if (invItem) {
      // Ledger-backed decrement — this used to bypass StockMovement
      // entirely, so HQ's dispatch to a franchise never appeared in the
      // ledger even though currentStock changed.
      await InventoryService.recordMovement(tx, {
        itemId: invItem.id,
        type: 'TRANSFER_OUT',
        quantity: -quantityNeeded,
        referenceType: 'FRANCHISE_ORDER',
        referenceId: orderId,
        note: orderNumber ? `Dispatched to franchise (Order ${orderNumber})` : 'Dispatched to franchise',
        precalculatedFifo: precalculatedFifo
      });
    }
  }

  // We allow dispatch even if batch stock is 0 (over-dispatch) as per earlier discussion
  // but we log it. If you want to block it, uncomment below:
  // if (remaining > 0) throw new Error(`Insufficient batch stock...`);
}
