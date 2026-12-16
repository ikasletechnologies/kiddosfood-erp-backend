import { resolveSkuPriceMaster } from '../../utils/sku-pricing';
import { resolveSellingPrice } from '../../utils/selling-price.util';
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

// Receipt at the franchise: credit its stock from the lots HQ dispatched
// (reservation allocations), falling back to the order price for any
// untracked remainder. Runs inside updateStatus's locked transaction.
async function creditFranchiseStockOnDelivery(tx: any, order: { id: string; franchiseId: string; orderNumber: string }, hq: any) {
  const id = order.id;
  const fullOrder = await tx.franchiseOrder.findUniqueOrThrow({
    where: { id },
    include: { items: { include: { product: true } } },
  });

  const reservation = await tx.inventoryReservation.findUnique({
    where: { franchiseOrderId: id },
    include: { allocations: { include: { inventoryBatch: true } } }
  });

  for (const item of fullOrder.items) {
    if (item.productType !== ProductType.FINISHED_GOOD) continue;
    const product = item.product;
    // Match by SKU alone when the product has one (name matching collapsed
    // distinct weight variants onto one row).
    const invItem = product.sku
      ? await tx.inventoryItem.findFirst({ where: { franchiseId: order.franchiseId, sku: product.sku } })
      : await tx.inventoryItem.findFirst({ where: { franchiseId: order.franchiseId, name: { equals: product.name, mode: 'insensitive' } } });

    let targetInvItem = invItem;
    if (!targetInvItem) {
      const sku = product.sku || `SKU-${Math.random().toString(36).substring(2, 7).toUpperCase()}`;
      targetInvItem = await tx.inventoryItem.create({
        data: {
          name: product.name,
          sku,
          category: 'FINISHED_GOOD',
          currentStock: 0,
          unit: 'PC',
          franchiseId: order.franchiseId,
          basePrice: product.basePrice,
          costPrice: item.unitPrice,
          isActive: true
        }
      });
    }

    const hqInvItem = await findHqStockItem(tx, hq?.id || null, product);
    let totalProcessedQty = 0;

    if (reservation && hqInvItem) {
      const itemAllocs = reservation.allocations.filter((a: any) => a.inventoryItemId === hqInvItem.id && a.consumedQty > 0);
      for (const alloc of itemAllocs) {
        if (totalProcessedQty >= item.quantity) break;
        const receiptQty = Math.min(alloc.consumedQty, item.quantity - totalProcessedQty);
        const trueUnitCost = alloc.inventoryBatch.unitCost || item.unitPrice;
        const batchNum = alloc.inventoryBatch.batchNumber;

        await InventoryService.recordMovement(tx, {
          itemId: targetInvItem.id,
          type: 'TRANSFER_IN',
          quantity: receiptQty,
          referenceType: 'FRANCHISE_ORDER',
          referenceId: id,
          note: `Received from HQ dispatch (Order ${fullOrder.orderNumber} Batch ${batchNum})`,
          receiveAtCost: { unitCost: trueUnitCost, batchNumber: batchNum }
        });
        await tx.productBatch.create({
          data: {
            productId: item.productId,
            franchiseId: order.franchiseId,
            quantity: receiptQty,
            batchCode: batchNum,
            expiryDate: alloc.inventoryBatch.expDate || new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
          }
        });
        totalProcessedQty += receiptQty;
      }
    }

    if (totalProcessedQty < item.quantity) {
      const fallbackQty = item.quantity - totalProcessedQty;
      await InventoryService.recordMovement(tx, {
        itemId: targetInvItem.id,
        type: 'TRANSFER_IN',
        quantity: fallbackQty,
        referenceType: 'FRANCHISE_ORDER',
        referenceId: id,
        note: `Received from HQ dispatch (Order ${fullOrder.orderNumber})`,
        receiveAtCost: { unitCost: item.unitPrice, batchNumber: `FO-${fullOrder.orderNumber}` }
      });
      await tx.productBatch.create({
        data: {
          productId: item.productId,
          franchiseId: order.franchiseId,
          quantity: fallbackQty,
          batchCode: `RECV-${order.orderNumber.substring(3)}-${item.productId.substring(0, 4)}`,
          expiryDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        }
      });
    }
  }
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

  private static async placeOrder(data: Parameters<typeof FranchiseOrderService.createOrder>[0], submissionId?: string) {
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

      for (const reqItem of data.items) {
        const product = products.find(p => p.id === reqItem.productId)!;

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
        const unitPrice = resolveSellingPrice('FRANCHISE', priceMaster, product) ?? 0;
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
        SocketService.io.emit('new-franchise-order', order);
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
        ]
      },
      include: { invoice: true }
    });

    const invoiceByOrderId = new Map<string, { id: string; invoiceNum: string; status: string; finalAmount: number }>();
    const invoiceByOrderNumber = new Map<string, { id: string; invoiceNum: string; status: string; finalAmount: number }>();

    for (const so of salesOrders) {
      if (so.invoice) {
        const invData = {
          id: so.invoice.id,
          invoiceNum: so.invoiceNum,
          status: so.invoice.status,
          finalAmount: so.invoice.finalAmount,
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
      const paidAmountSum = uniquePayments.reduce((sum, p) => sum + (p.paidAmount || 0), 0);
      const effectivePaidAmount = order.paymentStatus === 'PAID' ? Math.max(paidAmountSum, order.totalAmount) : paidAmountSum;
      const balanceDue = Math.max(0, Number((order.totalAmount - effectivePaidAmount).toFixed(2)));
      const effectivePaymentStatus = balanceDue <= 0.001 ? 'PAID' : (effectivePaidAmount > 0 ? 'PARTIAL' : order.paymentStatus);
      const hqReceived = uniquePayments.length > 0 && uniquePayments.every(p => p.approvedBy !== null && p.approvedBy !== undefined && p.approvedBy !== '');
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
        ]
      },
      include: { invoice: true }
    });

    const inv = salesOrder?.invoice ? {
      id: salesOrder.invoice.id,
      invoiceNum: salesOrder.invoiceNum,
      status: salesOrder.invoice.status,
      finalAmount: salesOrder.invoice.finalAmount,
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
    const paidAmountSum = uniquePayments.reduce((sum, p) => sum + (p.paidAmount || 0), 0);
    const effectivePaidAmount = order.paymentStatus === 'PAID' ? Math.max(paidAmountSum, order.totalAmount) : paidAmountSum;
    const balanceDue = Math.max(0, Number((order.totalAmount - effectivePaidAmount).toFixed(2)));
    const effectivePaymentStatus = balanceDue <= 0.001 ? 'PAID' : (effectivePaidAmount > 0 ? 'PARTIAL' : order.paymentStatus);
    const hqReceived = uniquePayments.length > 0 && uniquePayments.every(p => p.approvedBy !== null && p.approvedBy !== undefined && p.approvedBy !== '');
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

        await InventoryReservationService.releaseReservation(tx, id);

        // Reverse the receivable posted when the order was created
        // (FranchiseLedger ORDER debit + Franchise.outstandingAmount).
        const orderDebit = await tx.franchiseLedger.aggregate({
          where: { franchiseId: order.franchiseId, referenceType: FranchiseLedgerRefType.ORDER, referenceId: order.orderNumber, type: LedgerType.DEBIT },
          _sum: { amount: true }
        });
        const alreadyReversed = await tx.franchiseLedger.aggregate({
          where: { franchiseId: order.franchiseId, referenceType: FranchiseLedgerRefType.ADJUSTMENT, referenceId: order.orderNumber, type: LedgerType.CREDIT },
          _sum: { amount: true }
        });
        const toReverse = Number(((orderDebit._sum.amount || 0) - (alreadyReversed._sum.amount || 0)).toFixed(2));
        if (toReverse > 0.009) {
          const franchise = await tx.franchise.findUniqueOrThrow({ where: { id: order.franchiseId }, select: { outstandingAmount: true } });
          const newOutstanding = (franchise.outstandingAmount || 0) - toReverse;
          await tx.franchiseLedger.create({
            data: {
              franchiseId: order.franchiseId,
              type: LedgerType.CREDIT,
              amount: toReverse,
              balanceAfter: newOutstanding,
              referenceType: FranchiseLedgerRefType.ADJUSTMENT,
              referenceId: order.orderNumber,
              note: `Order ${order.orderNumber} cancelled — reversal of order debit`,
            }
          });
          await tx.franchise.update({ where: { id: order.franchiseId }, data: { outstandingAmount: newOutstanding } });
        }

        const reason = typeof extra?.notes === 'string' ? extra.notes.trim().slice(0, 500) : '';
        if (reason) updateData.notes = order.notes ? `${order.notes}\nCancelled: ${reason}` : `Cancelled: ${reason}`;
      }

      if (status === FranchiseOrderStatus.DISPATCHED) {
        const actual = extra?.actualDispatchDate ? new Date(extra.actualDispatchDate) : new Date();
        if (isNaN(actual.getTime())) throw new AppError('Invalid actualDispatchDate.', 400);
        updateData.actualDispatchDate = actual;
        updateData.delayStatus = order.expectedDispatchDate && actual > order.expectedDispatchDate ? 'DELAYED' : 'ON_TIME';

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
      SocketService.io.emit('franchise-order-updated', updatedOrder);
    } catch (err) {
      console.error('[Socket] Failed to emit franchise-order-updated', err);
    }
    return updatedOrder;
  }


  // ─── Payment ───────────────────────────────────────────────────────────
  static async recordPayment(id: string, amount?: number, accountId?: string, paidBy?: string, isHqAdmin: boolean = false) {
    return prisma.$transaction(async (tx) => {
      const order = await tx.franchiseOrder.findUnique({
        where: { id },
        include: { franchise: true }
      });
      if (!order) throw new Error('Order not found');

      const existingPayments = await tx.payment.findMany({
        where: {
          OR: [
            { linkedDocId: order.orderNumber },
            { linkedDocId: order.id },
            { transactionRef: { contains: order.orderNumber } }
          ],
          status: 'SUCCESS',
          isCancelled: false
        },
        include: { account: true }
      });

      const hq = await FranchiseService.getHqFranchiseOrNull(tx);
      const currentFranchise = await tx.franchise.findUnique({ where: { id: order.franchiseId } });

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
          if (!hqAccount || (hqAccount.franchiseId && hq && hqAccount.franchiseId !== hq.id)) {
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

        // 1. Credit HQ Account (INFLOW into selected HQ Cash/Bank/UPI account)
        await AccountService.adjustBalance(tx, hqAccount.id, totalAmountToReceive, 'INFLOW');

        // 2. Mark existing source payments as confirmed & received by HQ (Approved with HQ Account reference)
        const unapprovedIds = unapprovedPayments.map(p => p.id);
        await tx.payment.updateMany({
          where: { id: { in: unapprovedIds } },
          data: {
            approvedBy: paidBy || 'HQ_ADMIN',
            reversalOfPaymentId: hqAccount.id,
            transactionRef: `HQ Receipt confirmed for order ${order.orderNumber} in ${hqAccount.name}`
          }
        });

        // 3. Keep Order Payment Status as PAID (or update if needed)
        const updatedOrder = await tx.franchiseOrder.update({
          where: { id },
          data: { paymentStatus: 'PAID' },
          include: { items: { include: { product: true } }, franchise: true },
        });

        return updatedOrder;

      } else {
        // ─── FLOW B: FRANCHISE ADMIN PAYS HQ (SOURCE TRANSACTION FROM FRANCHISE ACCOUNT) ───
        if (order.paymentStatus === 'PAID') {
          throw new Error('This order has already been fully paid.');
        }

        const alreadyPaid = existingPayments.reduce((sum, p) => sum + p.paidAmount, 0);
        const balanceDue = Math.max(0, Number((order.totalAmount - alreadyPaid).toFixed(2)));

        if (balanceDue <= 0.001) {
          await tx.franchiseOrder.update({
            where: { id },
            data: { paymentStatus: 'PAID' }
          });
          throw new Error('This order has already been fully paid.');
        }

        const requestedAmount = (amount && amount > 0) ? amount : balanceDue;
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
        await AccountService.adjustBalance(tx, franchiseAcc.id, payAmount, 'OUTFLOW');

        // 4. Record SINGLE Source Payment (approvedBy is null until HQ confirms receipt)
        await tx.payment.create({
          data: {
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

        // 5. Update Franchise Ledger (CREDIT reducing outstanding balance to HQ)
        const newOutstanding = (currentFranchise?.outstandingAmount || 0) - payAmount;
        await tx.franchiseLedger.create({
          data: {
            franchiseId: order.franchiseId,
            type: LedgerType.CREDIT,
            amount: payAmount,
            balanceAfter: newOutstanding,
            referenceType: FranchiseLedgerRefType.PAYMENT,
            referenceId: order.orderNumber,
            note: `Payment to HQ for order ${order.orderNumber} via ${franchiseAcc.name}`,
          }
        });

        // 6. Update Franchise Outstanding Amount
        await tx.franchise.update({
          where: { id: order.franchiseId },
          data: { outstandingAmount: newOutstanding }
        });

        // 7. Update Franchise Order Payment Status
        const newPaymentStatus = (alreadyPaid + payAmount >= order.totalAmount - 0.001) ? 'PAID' : 'PARTIAL';
        const updatedOrder = await tx.franchiseOrder.update({
          where: { id },
          data: { paymentStatus: newPaymentStatus },
          include: { items: { include: { product: true } }, franchise: true },
        });

        return updatedOrder;
      }
    });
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
