import { VERIFIED_ONLINE } from '../finance/operation-accounts';
import { resolveSkuPriceMaster } from '../../utils/sku-pricing';
import prisma from '../../lib/prisma';
import { InventoryService } from '../inventory/inventory.service';
import SocketService from '../../lib/socket';
import { FinanceService } from '../finance/finance.service';
import { AccountService } from '../finance/account.service';
import { FranchiseService } from '../franchise/franchise.service';
import { isRealUnit } from '../../utils/order-item-unit.util';
import { assertBillablePrice, resolveSellingPrice, resolvePartyChannel, assertChannelPrice, type SellingChannel } from '../../utils/selling-price.util';
import { LotPricingService } from '../sales/lot-pricing.service';
import { convertMeasurement, ValidUnit } from '@businessgroupikasle/erp-units';
import { AppError } from '../../middleware/error.middleware';
import { writeAuditLog } from '../../lib/audit-log';
import { resolveSellerState } from '../../utils/gst-tax.util';
import { assertCanActOnFranchise, ownerKeyOf, ActingUser } from '../../utils/ownership.util';

// Legacy step-by-step POS order (audit H-08): only forward kitchen progress.
const POS_KITCHEN_TARGETS = ['PREPARING', 'READY', 'COMPLETED'];
const POS_KITCHEN_TRANSITIONS: Record<string, string[]> = {
  PENDING: ['PREPARING', 'READY', 'COMPLETED'],
  PREPARING: ['READY', 'COMPLETED'],
  READY: ['COMPLETED'],
};

// Atomic, collision-safe document numbering using NumberSequence table
async function nextDocumentNumber(tx: any, key: string, prefix: string, pad = 5): Promise<string> {
  const year = new Date().getFullYear();
  const seq = await tx.numberSequence.upsert({
    where: { key: `${key}_${year}` },
    create: { key: `${key}_${year}`, value: 1 },
    update: { value: { increment: 1 } },
  });
  return `${prefix}-${year}-${String(seq.value).padStart(pad, '0')}`;
}

/**
 * One POS line as checkout charges it: server-side selling price (the same
 * resolver POS search shows), GST rate, the master "Customer Retail
 * Discount" or the cashier's per-unit override, and the unit sold. Used by
 * checkout and by the profitability estimate, so both price a line the same.
 */
export async function resolvePosLine(
  tx: any,
  item: any,
  channel: SellingChannel,
  scopeFranchiseId: string | null,
) {
  const productId = item.productId || item.id;
  const product = await tx.product.findUnique({ where: { id: productId } });
  if (!product) throw new Error(`Product ${productId} not found`);

  const inv = product.sku
    ? await tx.inventoryItem.findFirst({ where: { sku: product.sku, franchiseId: scopeFranchiseId } })
    : await tx.inventoryItem.findFirst({ where: { name: { equals: product.name, mode: 'insensitive' }, franchiseId: scopeFranchiseId } });

  // A line drawn from a chosen finished-goods lot takes stock (and cost)
  // from that lot, which must be this branch's and sellable. The price is
  // the product's channel price either way — a lot never changes it.
  const lotId = typeof item.inventoryBatchId === 'string' ? item.inventoryBatchId.trim() : '';
  const lot = lotId
    ? await LotPricingService.resolveSaleLot(tx, { productId, productName: product.name, inventoryBatchId: lotId, unit: item.unit }, { franchiseId: scopeFranchiseId })
    : null;

  // Same resolver the product catalog uses for what POS search shows,
  // so the price shown is exactly the price charged.
  const priceMaster = product.sku ? await resolveSkuPriceMaster(tx, product.sku) : null;
  const unitPrice = resolveSellingPrice(channel, priceMaster || inv, product) ?? 0;
  assertChannelPrice(channel, unitPrice, product.name);
  assertBillablePrice(product, unitPrice);
  if (unitPrice <= 0) {
    throw new Error(`"${product.name}" has no selling price configured. Please update it in Inventory before selling.`);
  }

  const discountValue = channel === 'CUSTOMER' ? (inv?.discountValue ?? product.discountValue ?? 0) : 0;
  const discountType = inv?.discountType || product.discountType || 'PERCENT';
  const masterDiscountPerUnit = discountValue > 0
    ? (discountType === 'PERCENT' ? unitPrice * (discountValue / 100) : discountValue)
    : 0;
  // Cashier-edited line discount (₹ per unit) replaces the master
  // discount for that line. Same trust level as manualDiscount: no
  // item-master value to check it against, so it's only bounded to
  // the line's own price.
  const override = item.discountPerUnit;
  const itemDiscountPerUnit = override !== undefined && override !== null && Number.isFinite(Number(override))
    ? Math.min(Math.max(0, Number(override)), unitPrice)
    : masterDiscountPerUnit;

  // Real per-product tax rate, sourced server-side rather than trusting
  // item.taxPercent from the client (BUG 3 previously desynced this
  // from the order-level GST; trusting the client for it was a second,
  // separate hole).
  const taxPct = lot ? lot.taxPercent : (inv?.gstRate ?? product.taxPercent ?? 5);
  const quantity = Number(item.quantity) || 0;
  const lineTotal = Number((unitPrice * quantity).toFixed(2));
  const lineTax = Number((lineTotal * (taxPct / 100)).toFixed(2));
  const lineDiscount = Number((itemDiscountPerUnit * quantity).toFixed(2));

  // Unit the line is sold (and its stock deducted) in: the unit the
  // client sent, or — when none was sent ("NONE" = the inventory item's
  // own unit in convertUnitToBase) — that inventory item's unit, so the
  // saved line records a real UOM instead of the "NONE" placeholder.
  const unit = isRealUnit(item.unit) ? item.unit.trim() : (isRealUnit(inv?.unit) ? inv!.unit.trim() : 'NONE');

  return {
    productId, quantity, unit, unitPrice, lineTotal, lineTax, lineDiscount,
    inventoryBatchId: lot?.lotId ?? null,
    lotNumber: lot?.lotNumber ?? null,
    batchNumber: lot?.batchNumber ?? null,
    lotUnitCost: lot?.lotUnitCost ?? null,
  };
}

const COUNTER_BILL_DESCRIPTION = 'POS Counter Billing Sale';

/** Carries the checked total out of a rolled-back checkout. */
export class QuoteResult extends Error {
  constructor(readonly total: number) { super('quote'); Object.setPrototypeOf(this, new.target.prototype); }
}

export class POSService {

  // --- NEW NATIVE API FLOW (Step-by-Step) ---

  // Step 1: Create empty order shell
  static async createOrder(data: { franchiseId?: string, customerId?: string, orderType?: string }) {
    let fid: string | undefined = data.franchiseId;

    // Safety check: verify an explicitly-passed franchise actually exists.
    if (fid) {
      const exists = await prisma.franchise.findUnique({ where: { id: fid } });
      if (!exists) fid = undefined;
    }

    // No (valid) franchise given — default to HQ, not a literal id that may
    // not correspond to any real franchise in this database.
    if (!fid) {
      const hq = await FranchiseService.getHqFranchiseOrNull();
      fid = hq?.id;
    }

    if (!fid) {
      const first = await prisma.franchise.findFirst();
      if (!first) throw new Error('No franchises found in the system. Please create one first.');
      fid = first.id;
    }

    return prisma.$transaction(async (tx) => {
      const invoiceNum = await nextDocumentNumber(tx, 'INV', 'INV');
      return tx.order.create({
        data: {
          invoiceNum,
          franchiseId: fid!,
          customerId: (data.customerId && !/walk[-_ ]?in/i.test(data.customerId)) ? data.customerId : null,
          status: 'PENDING',
          paymentStatus: 'UNPAID',
          orderType: data.orderType || 'TAX_INVOICE',
          stateOfSupply: await resolveSellerState(fid),
          subTotal: 0, 
          taxAmount: 0, 
          discountAmount: 0, 
          totalAmount: 0
        }
      });
    });
  }

  // Step 2: Add Items
  static async addItemsToOrder(orderId: string, items: { productId: string, quantity: number, price?: number }[]) {
     if (!Array.isArray(items) || items.length === 0) throw new AppError('At least one item is required.', 400);
     return prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
        const current = await tx.order.findUnique({ where: { id: orderId }, select: { status: true } });
        if (!current) throw new AppError('Order not found', 404);
        // Only an open kitchen order can still take items (audit H-08): a
        // completed sale / tax invoice must never be altered this way.
        if (!['PENDING', 'PREPARING'].includes(current.status)) {
          throw new AppError(`Items cannot be added to a ${current.status} order.`, 409);
        }
        for (const it of items) {
           const quantity = Number(it?.quantity);
           if (!Number.isFinite(quantity) || quantity <= 0) throw new AppError('Every item needs a quantity greater than zero.', 400);
           const prod = await tx.product.findUnique({ where: { id: it.productId } });
           if (!prod) throw new AppError(`Product ${it.productId} not found`, 404);
           // Server-side price (audit H-08): the client-supplied `price` used
           // to be taken as-is. Same channel price resolution as checkout.
           const priceMaster = prod.sku ? await resolveSkuPriceMaster(tx, prod.sku) : null;
           const price = resolveSellingPrice('CUSTOMER', priceMaster, prod) ?? 0;
           assertBillablePrice(prod, price);
           if (!(price > 0)) {
             throw new AppError(`Product "${prod.name}" does not have a valid selling price configured. Please update its Customer Retail price in inventory.`, 400);
           }

           const total = Number((price * quantity).toFixed(2));
           const tax = Number((total * ((prod.taxPercent ?? 0) / 100)).toFixed(2));

           await tx.orderItem.create({
              data: {
                 orderId,
                 productId: it.productId,
                 quantity,
                 price,
                 taxAmount: tax,
                 totalAmount: total
              }
           });
        }

        // Recalculate totals from the server-priced lines (per-product GST).
        const orderItems = await tx.orderItem.findMany({ where: { orderId } });
        const finalSubTotal = orderItems.reduce((acc, obj) => acc + (obj.totalAmount || 0), 0);
        const finalTax = Number(orderItems.reduce((acc, obj) => acc + (obj.taxAmount || 0), 0).toFixed(2));
        const finalTotal = Math.ceil(Number((finalSubTotal + finalTax).toFixed(2))); // round-off always up

        const updatedOrder = await tx.order.update({
          where: { id: orderId },
          data: {
            subTotal: finalSubTotal,
            taxAmount: finalTax,
            totalAmount: finalTotal
          },
          include: { orderItems: { include: { product: true } } }
        });

        try {
          SocketService.notify('new-order', updatedOrder.franchiseId, updatedOrder);
        } catch (err) {
          console.error('[Socket] Failed to emit new-order', err);
        }

        return updatedOrder;
     });
  }

  // Step 3 & 4: Status Updates and Inventory Deduction Enforcement
  /**
   * Kitchen progress for an open POS order (audit H-08).
   *
   * This route used to write ANY status to ANY Order — including B2B tax
   * invoices (same table) — so CANCELLED/REFUNDED bypassed cancelInvoice's
   * payment/dispatch/return checks and reversed nothing, and every repeated
   * COMPLETED posted another CustomerLedger SALE debit; side effects ran
   * outside any transaction with failures swallowed. Now: only forward
   * kitchen moves (PENDING -> PREPARING -> READY -> COMPLETED), row-locked,
   * owner-checked, all side effects in the same transaction, exactly once.
   * A sale is cancelled by cancelling its invoice; goods come back through
   * Sales Returns.
   */
  static async updateOrderStatus(orderId: string, status: string, actor?: ActingUser | null) {
    if (!POS_KITCHEN_TARGETS.includes(status)) {
      throw new AppError('Only kitchen progress (PREPARING, READY, COMPLETED) can be set here. Cancel a sale by cancelling its invoice; take goods back through Sales Returns.', 400);
    }
    const order = await prisma.$transaction(async (tx) => {
      const locked: any[] = await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
      if (!locked.length) throw new AppError('Order not found', 404);
      const before = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
      if (actor) await assertCanActOnFranchise(actor, before.franchiseId, 'order', tx);
      if (!(POS_KITCHEN_TRANSITIONS[before.status] || []).includes(status)) {
        throw new AppError(`An order cannot move from ${before.status} to ${status}.`, 409);
      }

      if (status === 'READY' || status === 'COMPLETED') {
        await this.deductInventoryIfNecessary(orderId, tx);
      }

      const updated = await tx.order.update({ where: { id: orderId }, data: { status: status as any } });

      if (status === 'COMPLETED') {
        // Receivable posted exactly once per sale (a walk-in has no customer).
        if (updated.customerId) {
          const posted = await tx.customerLedger.count({ where: { referenceType: 'SALE', referenceId: updated.id } });
          if (!posted) {
            await tx.customerLedger.create({
              data: {
                customerId: updated.customerId,
                type: 'DEBIT',
                amount: updated.totalAmount,
                paymentMode: null,
                referenceType: 'SALE',
                referenceId: updated.id,
                note: `POS Sale — Invoice #${updated.invoiceNum}`
              }
            });
          }
        }
        await FinanceService.createInvoiceFromOrder(orderId, tx);
      }

      await writeAuditLog(tx, {
        module: 'POS_ORDER',
        action: `STATUS_${status}`,
        recordId: orderId,
        oldValue: { status: before.status },
        newValue: { status, invoiceNum: before.invoiceNum },
        actor
      });
      return updated;
    });

    try {
      SocketService.notify('order-updated', order.franchiseId, order);
    } catch (err) {
      console.error('[Socket] Failed to emit order-updated', err);
    }
    return order;
  }

  // Core Deduction Engine wrapped in DB Transaction
  static async deductInventoryIfNecessary(orderId: string, externalTx?: any) {
    const run = async (tx: any) => {
       const order = await tx.order.findUnique({
          where: { id: orderId },
          include: { orderItems: { include: { product: { include: { recipe: { include: { recipeItems: true } } } } } } }
       });

       if (!order) throw new Error('Order not found');
       
       // Safety 2: Prevent Double Deduction
       if (order.inventory_deducted) return order;

       // 1. Inventory Deduction Engine
       for (const orderItem of order.orderItems) {
         const product = orderItem.product;

         // Phase 3: Only menu items will deduct stock
         if (product && product.is_menu_item) {
           if (product.recipe) {
             const scalar = orderItem.quantity / product.recipe.yieldQty;
             // Actual FIFO cost of whatever this line item consumed, summed
             // across its recipe ingredients, instead of relying on a live
             // recipe-average recompute at P&L time.
             let lineCost = 0;

             for (const item of product.recipe.recipeItems) {
               const rawRequired = item.quantityRequired * scalar;

               // Safety 1: Check Stock Before Deduct
               const inventoryItem = await tx.inventoryItem.findUnique({
                 where: { id: item.inventoryItemId }
               });

               if (!inventoryItem) throw new Error(`Inventory mapping missing for recipe item in ${product.name}`);

               let requiredInBaseUnit = rawRequired;
               if (item.unit && inventoryItem.unit && item.unit.toUpperCase() !== inventoryItem.unit.toUpperCase() && item.unit.toUpperCase() !== 'UNIT') {
                 try {
                   requiredInBaseUnit = convertMeasurement(rawRequired, item.unit.toUpperCase() as ValidUnit, inventoryItem.unit.toUpperCase() as ValidUnit).toNumber();
                 } catch (convErr: any) {
                   console.warn(`[POS] Unit conversion fallback for ${inventoryItem.name}: ${convErr.message}`);
                   requiredInBaseUnit = rawRequired;
                 }
               }

               if (inventoryItem.currentStock < requiredInBaseUnit) {
                 throw new Error(`Out of stock: ${inventoryItem.name}. Required: ${requiredInBaseUnit} ${inventoryItem.unit}, Stock: ${inventoryItem.currentStock} ${inventoryItem.unit}`);
               }

               // Deduct stock explicitly inside tx
               const { fifo } = await InventoryService.recordMovement(tx, {
                 itemId: item.inventoryItemId,
                 type: 'SALES_OUT',
                 quantity: -rawRequired,
                 transactionUnit: item.unit,
                 referenceType: 'ORDER',
                 referenceId: order.id,
                 note: `Auto-deduction for Order ${order.invoiceNum} (Product: ${product.name})`
               });

               const untracked = requiredInBaseUnit - (fifo?.consumedFromBatches || 0);
               lineCost += (fifo?.totalCost || 0) + (untracked > 0 ? untracked * (inventoryItem.costPrice || 0) : 0);
             }

             await tx.orderItem.update({
               where: { id: orderItem.id },
               data: {
                 unitCost: orderItem.quantity > 0 ? lineCost / orderItem.quantity : 0,
                 totalCost: lineCost,
               },
             });
           } else {
             // FALLBACK: If no recipe exists, deduct directly from the
             // InventoryItem with matching SKU or Name. order.franchiseId is
             // a real Franchise id (Order.franchiseId is a required column,
             // never null) — but InventoryItem scoping uses the separate
             // null-means-HQ convention, so it must be resolved through the
             // same canonical converter every other writer uses, not
             // compared to order.franchiseId directly. Comparing directly
             // is exactly what silently found nothing for every correctly
             // HQ-scoped (franchiseId=NULL) item once normalized.
             const scopeFranchiseId = await FranchiseService.toInventoryScopeId(tx, order.franchiseId);
             // Match by SKU alone when the product has one — OR-ing in a
             // name match let two distinctly-SKU'd weight variants sharing
             // the same product name (e.g. 250G/500G) collide, since
             // findFirst has no reason to prefer the SKU-matching row over
             // any other row the name also matches. Name-only lookup is
             // only correct for the legacy case of a product with no SKU.
             const inventoryItem = product.sku
               ? await tx.inventoryItem.findFirst({ where: { sku: product.sku, franchiseId: scopeFranchiseId } })
               : await tx.inventoryItem.findFirst({ where: { name: { equals: product.name, mode: 'insensitive' }, franchiseId: scopeFranchiseId } });

             // A silent no-op here used to let the sale, payment, and
             // account balance all complete while reporting
             // inventory_deducted=true with zero stock actually moved — and
             // that flag then permanently blocked any retry (see the
             // "Safety 2" guard above). Failing the whole transaction is
             // the safe behavior: no Order, no Payment, no Account update,
             // no false inventory_deducted, until the real mapping exists.
             if (!inventoryItem) {
               throw new Error(`Inventory item not found for SKU ${product.sku || product.name} — cannot complete this sale.`);
             }

             // Apply unit conversion
             const conversionResult = await InventoryService.convertUnitToBase(inventoryItem.id, orderItem.unit || 'NONE', orderItem.quantity, tx);
             const requiredBaseQty = conversionResult.requiredBaseQty;
             const unitId = conversionResult.unitId;

             if (inventoryItem.currentStock < requiredBaseQty) {
               throw new Error(`Out of stock: ${inventoryItem.name}. Required: ${requiredBaseQty} (Base Units), Stock: ${inventoryItem.currentStock}`);
             }

             // This is the path finished goods sold as-is (produced via the
             // Production module) take — so `fifo` here reflects the exact
             // ProductBatch(es) this sale drew from (see InventoryBatch.productBatchId).
             const { fifo } = await InventoryService.recordMovement(tx, {
               itemId: inventoryItem.id,
               type: 'SALES_OUT',
               quantity: -orderItem.quantity, // original selected quantity
               baseQty: -requiredBaseQty,     // converted base quantity
               transactionUnit: unitId,
               referenceType: 'ORDER',
               referenceId: order.id,
               note: `Direct auto-deduction for Order ${order.invoiceNum} (No recipe)`
             });

             const untracked = requiredBaseQty - (fifo?.consumedFromBatches || 0);
             const totalCost = (fifo?.totalCost || 0) + untracked * (inventoryItem.costPrice || 0);
             await tx.orderItem.update({
               where: { id: orderItem.id },
               data: {
                 unitCost: orderItem.quantity > 0 ? totalCost / orderItem.quantity : 0,
                 totalCost,
               },
             });
           }
         }
       }

       // 2. Mark Final
       return tx.order.update({
         where: { id: orderId },
         data: { inventory_deducted: true },
         include: { orderItems: true }
       });
    };
    return externalTx ? run(externalTx) : prisma.$transaction(run);
  }

  // Step 5: Finalize Payment
  static async payOrder(orderId: string, method: 'CASH'|'UPI'|'CARD', accountId: string, createdBy?: string, requestedAmount?: unknown) {
    if (!accountId) throw new Error('Source Account ID is required for POS payments.');

    return prisma.$transaction(async (tx) => {
      // Row lock: a double-submitted payment serializes here (audit H-08).
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
      const order = await tx.order.findUnique({
        where: { id: orderId },
        include: { invoice: true }
      });
      if (!order) throw new AppError('Order not found', 404);
      if (order.status === 'CANCELLED' || order.status === 'REFUNDED') throw new AppError(`Cannot take payment for a ${order.status} order.`, 409);

      // The money must land in an account of the order's own franchise/HQ.
      const account = await tx.account.findUnique({ where: { id: accountId }, select: { franchiseId: true } });
      if (!account) throw new AppError('Payment account not found', 404);
      if ((await ownerKeyOf(account.franchiseId, tx)) !== (await ownerKeyOf(order.franchiseId, tx))) {
        throw new AppError('The selected account does not belong to this order\'s branch.', 403);
      }

      // Pay only what is still outstanding — this used to charge the full
      // total again on every call.
      const paidSoFar = (await tx.payment.aggregate({ where: { orderId, status: 'PAID', isCancelled: false }, _sum: { paidAmount: true } }))._sum.paidAmount || 0;
      const outstanding = Number((order.totalAmount - paidSoFar).toFixed(2));
      if (outstanding <= 0.009) throw new AppError('This order is already fully paid.', 409);

      const amount = requestedAmount === undefined || requestedAmount === null || requestedAmount === '' ? outstanding : Number(requestedAmount);
      if (!(amount > 0)) throw new AppError('Enter a payment amount greater than zero.', 400);
      if (amount > outstanding + 0.009) throw new AppError(`The payment (₹${amount.toFixed(2)}) is more than the ₹${outstanding.toFixed(2)} still due on this order.`, 400);

      // Ensure invoice exists
      let invoice = order.invoice;
      if (!invoice) {
        invoice = await FinanceService.createInvoiceFromOrder(orderId, tx);
      }

      // 1. Create Centralized Payment via FinanceService. It also posts the
      // CustomerLedger CREDIT for a customer and recomputes the invoice /
      // order payment status — the separate ledger write that followed here
      // credited every customer payment TWICE.
      await FinanceService.createPayment({
        tx,
        amount,
        flow: 'IN',
        status: 'PAID',
        sourceAccount: accountId,
        method: method,
        sourceModule: 'POS',
        linkedDocType: 'INVOICE',
        linkedDocId: order.invoiceNum,
        entityType: order.partyType || (order.customerId ? 'CUSTOMER' : undefined),
        entityId: order.customerId || order.partyId || undefined,
        orderId: order.id,
        invoiceId: invoice?.id,
        franchiseId: order.franchiseId,
        createdBy: createdBy || 'POS_SYSTEM'
      });

      // 2. Payment status was recomputed from actual payments by createPayment.
      return tx.order.findUniqueOrThrow({
        where: { id: orderId },
        include: { payments: true, invoice: true, orderItems: { include: { product: true } }, customer: true }
      });
    });
  }


  // --- LEGACY SUPPORT ---
  /**
   * Main POS Checkout Flow (Legacy, wraps old calls)
   */
  static async checkout(data: {
    franchiseId?: string,
    customerId?: string,
    // Actual party type/id for the sale — the frontend already collects a
    // Customer/Dealer/Franchise selection for Counter Billing, but this
    // legacy checkout previously discarded it entirely (see BUG 1: it wrote
    // a fake 'WALK_IN' string as if it were a real Customer.id FK and always
    // hardcoded entityType to 'CUSTOMER', even for Dealer sales).
    partyType?: 'CUSTOMER' | 'DEALER' | 'FRANCHISE',
    partyId?: string,
    customerName?: string,
    accountId?: string,
    items: { productId: string, quantity: number, price: number, taxPercent?: number, inventoryBatchId?: string | null }[],
    subTotal: number,
    taxAmount: number,
    discountAmount: number,
    totalAmount: number,
    // Cashier-entered ad-hoc discount, separate from the per-item "Customer
    // Retail Discount" — there's nothing in the item master to validate this
    // against, so it's trusted, but only up to what's left on the bill after
    // the (server-recomputed) product discount. See the price/discount
    // resolution below for why `discountAmount`/`totalAmount` above are no
    // longer used to determine what's actually charged.
    manualDiscount?: number,
    paymentMode: string,
    // Credit sale ("Other/Credit Payments" at the counter): the bill is
    // booked against a real Customer/Dealer and only `paidAmount` (0..total)
    // is collected now — the rest stays outstanding, same recording as a
    // Sale Invoice created with a partial/zero receivedAmount.
    creditSale?: boolean,
    paidAmount?: number
  },
  /**
   * Online payment only, and never taken from a request body.
   * quoteOnly: check the bill and work out its total; nothing is saved.
   * payment: the confirmed Razorpay payment this bill is made for.
   */
  online: { quoteOnly?: boolean; payment?: { id: string; amount: number; reference: string } } = {}) {
    // Validate prices first before proceeding
    if (data.items) {
      for (const item of data.items) {
        if (!(Number.isFinite(Number(item.quantity)) && Number(item.quantity) > 0)) {
          throw new AppError('Every item needs a quantity greater than zero.', 400);
        }
        const price = item.price || (item as any).unitPrice || 0;
        if (price <= 0) {
          throw new Error(`Cannot checkout. One or more items do not have a valid selling price configured.`);
        }
      }
    }

    let fid = data.franchiseId;
    if (!fid) {
      // "First active franchise" is not a valid definition of HQ (see
      // FranchiseService.getHqFranchise) — an arbitrary branch silently
      // absorbing a checkout meant for HQ is worse than a clear error here.
      const hq = await FranchiseService.getHqFranchiseOrNull();
      fid = hq?.id;
      if (!fid) throw new Error('No HQ franchise is configured (Franchise.isHQ). Set isHQ=true on exactly one franchise before checking out without an explicit franchise.');
    }

    // Resolve the real party this sale is attributed to. data.customerId
    // only ever carries a real Customer.id (frontend leaves it undefined for
    // Walk-in and for Dealer sales); data.partyId is the analogous id for a
    // non-customer party (e.g. a selected Dealer) when one actually exists.
    // Neither is a fake sentinel — when there's no real master-table row
    // (Walk-in, or a Dealer with no record on file), both stay undefined so
    // Payment.entityId is never set to a made-up id like 'WALK_IN'.
    const resolvedPartyType: 'CUSTOMER' | 'DEALER' | 'FRANCHISE' =
      data.partyType === 'DEALER' ? 'DEALER' :
      data.partyType === 'FRANCHISE' ? 'FRANCHISE' : 'CUSTOMER';
    const hasRealCustomer = !!(data.customerId && !/walk[-_ ]?in/i.test(data.customerId));
    const hasRealParty = resolvedPartyType !== 'CUSTOMER' && !!data.partyId;
    const resolvedPartyId = hasRealParty ? data.partyId : undefined;
    const resolvedEntityId = hasRealCustomer ? data.customerId : resolvedPartyId;

    if (resolvedPartyType === 'DEALER' && resolvedPartyId) {
      const dealer = await prisma.dealer.findUnique({ where: { id: resolvedPartyId } });
      if (!dealer) throw new Error('Selected dealer not found.');
      if (dealer.status === 'INACTIVE') {
        throw new Error('Dealer is inactive. This operation is not allowed.');
      }
    }
    // Fallback label used only when there's no real master-table id to
    // resolve a display name from — flows into Payment.transactionRef so
    // FinanceService.getPayments shows it instead of falling through to the
    // generic "Manual Entry" string (see resolvePartyName/getPayments).
    const displayName = data.customerName || (resolvedPartyType === 'DEALER' ? 'Dealer' : 'Walk-in Customer');

    const isCreditSale = !!data.creditSale;
    if (isCreditSale) {
      if (resolvedPartyType === 'FRANCHISE') {
        throw new Error('Franchise sales are billed to franchise credit through Franchise Orders, not a POS credit sale.');
      }
      if (!hasRealCustomer && !(resolvedPartyType === 'DEALER' && resolvedPartyId)) {
        throw new Error('Select a customer or dealer for a credit sale — a walk-in bill cannot be left unpaid.');
      }
    }

    // A settled business day is a closed accounting period — its snapshot
    // (see closeDay) must not silently drift because a new sale landed in
    // the same calendar day after close. The next calendar day opens a new
    // session automatically (startOfToday() advances), so this only blocks
    // same-day sales after that day's terminal has already been closed.
    const existingSettlement = await prisma.dailySettlement.findUnique({
      where: { franchiseId_businessDate: { franchiseId: fid, businessDate: this.startOfToday() } }
    });
    if (existingSettlement) {
      throw new Error('This business day has already been closed (Day Settlement complete). Start a new business day before recording new sales.');
    }

    const result = await prisma.$transaction(async (tx) => {
      if (online.payment) {
        // One bill per online payment, however often it is confirmed.
        await tx.$queryRaw`SELECT id FROM "OnlinePayment" WHERE id = ${online.payment.id} FOR UPDATE`;
        const saved = await tx.onlinePayment.findUniqueOrThrow({ where: { id: online.payment.id } });
        if (saved.status === 'POSTED') {
          return tx.order.findUniqueOrThrow({ where: { id: saved.resultId! }, include: { orderItems: { include: { product: true } }, payments: true, customer: true, invoice: true, franchise: true } });
        }
        if (saved.status !== 'PAID' || saved.refundId) throw new AppError('This online payment is not confirmed.', 409);
      }
      const invoiceNum = await nextDocumentNumber(tx, 'INV', 'INV');

      // Server-side price/discount trust boundary. The frontend already
      // resolves the right channel price for display, but a client can send
      // anything in item.price/unitPrice or discountAmount — this re-derives
      // every line's price, tax rate, and "Customer Retail Discount" (a
      // customer-channel-only modifier — see the edit page's UI label) from
      // the same InventoryItem/Product record used for the stock-deduction
      // lookup further below, scoped the same way, so a forged Dealer
      // unitPrice of ₹1 (when the configured Dealer price is ₹40) — or a
      // Customer discount smuggled into a Dealer/Franchise sale — can never
      // reach the invoice.
      const scopeFranchiseId = await FranchiseService.toInventoryScopeId(tx, fid);
      const channel = await resolvePartyChannel(tx, resolvedPartyType, resolvedEntityId);
      const resolvedLines = await Promise.all(data.items.map((item: any) => resolvePosLine(tx, item, channel, scopeFranchiseId)));

      const serverSubtotal = Number(resolvedLines.reduce((s, l) => s + l.lineTotal, 0).toFixed(2));
      const serverTax = Number(resolvedLines.reduce((s, l) => s + l.lineTax, 0).toFixed(2));
      const serverProductDiscount = Number(resolvedLines.reduce((s, l) => s + l.lineDiscount, 0).toFixed(2));
      // A cashier-entered ad-hoc discount has nothing in the item master to
      // validate it against, so it's trusted — but only up to what's
      // actually left on the bill, so a forged discountAmount/manualDiscount
      // can never flip the total negative or exceed the real subtotal+tax.
      const requestedManualDiscount = Math.max(0, Number(data.manualDiscount) || 0);
      const manualDiscountCap = Math.max(0, serverSubtotal + serverTax - serverProductDiscount);
      const manualDiscount = Math.min(requestedManualDiscount, manualDiscountCap);
      const finalDiscountAmount = Number((serverProductDiscount + manualDiscount).toFixed(2));
      // Round-off always goes UP to the next rupee (never down); rounded to
      // paise first so float noise doesn't bump an already-exact total.
      const finalTotalAmount = Math.ceil(Number(Math.max(0, serverSubtotal + serverTax - finalDiscountAmount).toFixed(2)));

      // Amount actually collected now. A credit sale collects 0..total and
      // leaves the rest outstanding. A normal counter sale must be paid in
      // full: the cashier's Paid Amount (cash tendered may exceed the bill —
      // the excess is change, not revenue) is required and must cover the
      // server-computed total. Selecting a payment mode alone never counts
      // as payment — an empty/₹0/short Paid Amount used to be booked as a
      // full payment here, marking unpaid bills PAID with zero outstanding.
      const requestedPaid = Number(data.paidAmount);
      const hasPaidAmount = data.paidAmount !== undefined && data.paidAmount !== null
        && String(data.paidAmount).trim() !== '' && Number.isFinite(requestedPaid);
      if (!isCreditSale && (!hasPaidAmount || requestedPaid < finalTotalAmount - 0.01)) {
        const paidLabel = hasPaidAmount ? Math.max(0, requestedPaid) : 0;
        throw new Error(
          `Paid amount ₹${paidLabel} is less than the bill total ₹${finalTotalAmount}. ` +
          'Collect the full amount, or save it as a credit sale against a customer or dealer.'
        );
      }
      if (online.payment && Math.abs(online.payment.amount - finalTotalAmount) > 0.009) {
        throw new AppError(`The bill is now ₹${finalTotalAmount} but ₹${online.payment.amount} was paid. Prices changed after the payment started.`, 409);
      }
      const receivedNow = isCreditSale
        ? Math.min(Math.max(0, hasPaidAmount ? requestedPaid : 0), finalTotalAmount)
        : finalTotalAmount;
      const paymentStatus = receivedNow >= finalTotalAmount - 0.01 ? 'PAID' : receivedNow > 0 ? 'PARTIAL' : 'UNPAID';

      const order = await tx.order.create({
        data: {
          invoiceNum,
          franchiseId: fid,
          customerId: hasRealCustomer ? data.customerId : null,
          partyType: resolvedPartyType,
          partyId: resolvedPartyId || null,
          customerName: data.customerName || null,
          orderType: 'TAX_INVOICE',
          // Goods handed over at the counter are supplied in the seller's state.
          stateOfSupply: await resolveSellerState(fid),
          subTotal: serverSubtotal,
          taxAmount: serverTax,
          discountAmount: finalDiscountAmount,
          totalAmount: finalTotalAmount,
          status: 'COMPLETED',
          paymentStatus,
          ...(isCreditSale ? { paymentType: 'CREDIT' } : {}),
          orderItems: {
            create: resolvedLines.map(l => ({
              productId: l.productId,
              quantity: l.quantity,
              unit: l.unit,
              price: l.unitPrice,
              // Additive population of an already-existing, previously-unused
              // schema field: the per-line channel/"Customer Retail Discount"
              // as a percentage of gross, derived from the already-computed
              // lineDiscount/unitPrice/quantity. Does not change price,
              // taxAmount, or totalAmount, and does not affect any POS
              // calculation, total, or receipt — it only makes this line's
              // discount reconstructable later (e.g. for Sales Return
              // reversal), which was previously lost outside the order-level
              // discountAmount aggregate.
              discountPct: l.unitPrice > 0 && l.quantity > 0
                ? Number(((l.lineDiscount / (l.unitPrice * l.quantity)) * 100).toFixed(4))
                : 0,
              taxAmount: l.lineTax,
              totalAmount: l.lineTotal,
              // Lot the line was sold from (null = standard FIFO line).
              inventoryBatchId: l.inventoryBatchId,
              lotNumber: l.lotNumber,
              batchNumber: l.batchNumber,
            }))
          },
        },
        include: { orderItems: true, customer: true }
      });

      // 1. Create Tax Invoice in DB inside the same transaction
      const invoice = await tx.invoice.create({
        data: {
          orderId: order.id,
          totalAmount: order.subTotal,
          taxAmount: order.taxAmount,
          finalAmount: order.totalAmount,
          status: paymentStatus === 'PAID' ? 'PAID' : 'PENDING',
          description: isCreditSale ? `${COUNTER_BILL_DESCRIPTION} (Credit)` : COUNTER_BILL_DESCRIPTION,
          notes: displayName ? `Counter Sale - ${displayName}` : 'Counter Sale'
        }
      });

      // 2. Handle Payment through central logic
      const accountTypeMap: Record<string, string> = {
        'CASH': 'CASH',
        'UPI': 'UPI',
        'CARD': 'BANK',
        'BANK_TRANSFER': 'BANK'
      };
      const targetType = accountTypeMap[data.paymentMode] || 'CASH';
      
      // Use provided accountId or fallback to default for the payment mode
      let finalAccountId = data.accountId;
      if ((!finalAccountId || finalAccountId === "") && data.paymentMode === 'ONLINE') finalAccountId = 'ONLINE';
      if (!finalAccountId || finalAccountId === "") {
        const defaultAccount = await tx.account.findFirst({
          where: { 
            type: targetType as any,
            status: 'ACTIVE',
            franchiseId: fid || null
          }
        });
        finalAccountId = defaultAccount?.id || targetType;
      }
      
      // A credit sale with nothing collected now creates no Payment row and
      // moves no money — the invoice simply stays PENDING/outstanding.
      const receipt = receivedNow > 0 ? await FinanceService.createPayment({
        tx,
        amount: receivedNow,
        flow: 'IN',
        status: 'PAID',
        sourceAccount: finalAccountId, 
        method: data.paymentMode,
        sourceModule: 'POS',
        linkedDocType: 'INVOICE',
        linkedDocId: order.invoiceNum,
        entityType: resolvedPartyType,
        entityId: resolvedEntityId,
        // Only actually used by FinanceService.createPayment/getPayments as
        // a display fallback when entityId can't be resolved to a real
        // master-table row (Walk-in, or a Dealer with no record) — see BUG 1.
        note: displayName,
        orderId: order.id,
        invoiceId: invoice.id,
        franchiseId: fid,
        ...(online.payment || online.quoteOnly ? { [VERIFIED_ONLINE]: true } : {}),
        ...(online.payment ? { reference: online.payment.reference, idempotencyKey: `rzp:${online.payment.id}` } : {}),
        createdBy: 'POS_CHECKOUT'
      }) : null;

      // 3. Customer Ledger. Every sale to a real customer DEBITs the full bill
      // as a SALE (what the customer owes). Whatever was collected now is
      // already CREDITed by FinanceService.createPayment above (entityType
      // CUSTOMER), so the balance is exactly the unpaid remainder: 0 for a
      // fully paid bill, total − paid for a credit sale. (A counter sale used
      // to write a second PAYMENT CREDIT here and no SALE DEBIT, which
      // double-counted the payment and never showed the bill as owed.)
      if (hasRealCustomer && data.customerId) {
        await tx.customerLedger.create({
          data: {
            customerId: data.customerId,
            type: 'DEBIT',
            amount: finalTotalAmount,
            paymentMode: receivedNow > 0 ? receipt?.paymentMode ?? null : null,
            referenceType: 'SALE',
            referenceId: order.id,
            note: isCreditSale
              ? `POS Credit Sale — Invoice #${order.invoiceNum}`
              : `POS Counter Sale — Invoice #${order.invoiceNum}`
          }
        });
      }

      // 4. Inventory Deduction
      for (let i = 0; i < data.items.length; i++) {
        const item = data.items[i];
        const orderItem = order.orderItems[i];
        const product = await tx.product.findUnique({
          where: { id: item.productId || (item as any).id },
          include: { recipe: { include: { recipeItems: true } } }
        });

        if (product) {
          const pName = (product.name || '').trim();
          let lineCost = 0;
          const scopeFranchiseId = await FranchiseService.toInventoryScopeId(tx, fid);

          // Look for direct Finished Goods / Inventory Item first
          const inventoryItem = product.sku
            ? await tx.inventoryItem.findFirst({ where: { sku: product.sku, franchiseId: scopeFranchiseId } })
            : await tx.inventoryItem.findFirst({ where: { name: { equals: pName, mode: 'insensitive' }, franchiseId: scopeFranchiseId } });

          if (inventoryItem) {
            const itemUnit = (item as any).unit || 'NONE';
            const conversionResult = await InventoryService.convertUnitToBase(inventoryItem.id, itemUnit, item.quantity, tx);
            const requiredBaseQty = conversionResult.requiredBaseQty;
            const unitId = conversionResult.unitId;

            if (inventoryItem.currentStock < requiredBaseQty) {
              throw new Error(`Out of stock: ${inventoryItem.name}. Required: ${requiredBaseQty} (Base Units), Stock: ${inventoryItem.currentStock}`);
            }

            // A lot line is deducted from exactly that lot (locked and
            // re-checked, net of reservations); other lines keep FIFO.
            const lotLine = resolvedLines[i];
            const precalculatedFifo = lotLine?.inventoryBatchId
              ? await InventoryService.depleteLot(tx, inventoryItem.id, lotLine.inventoryBatchId, requiredBaseQty)
              : undefined;
            const { fifo } = await InventoryService.recordMovement(tx, {
              itemId: inventoryItem.id,
              type: 'SALES_OUT',
              quantity: -item.quantity,
              baseQty: -requiredBaseQty,
              transactionUnit: unitId,
              referenceType: 'ORDER',
              referenceId: order.id,
              note: `POS Sale: ${item.quantity}x ${product.name}${lotLine?.lotNumber ? ` (Lot ${lotLine.lotNumber})` : ''}`,
              precalculatedFifo
            });
            const untracked = requiredBaseQty - (fifo?.consumedFromBatches || 0);
            lineCost = (fifo?.totalCost || 0) + untracked * (inventoryItem.costPrice || 0);
          } else if (product.recipe && product.recipe.recipeItems.length > 0) {
            // Recipe on-demand deduction fallback
            const scalar = item.quantity / product.recipe.yieldQty;
            for (const ri of product.recipe.recipeItems) {
              const rawQuantityToDeduct = ri.quantityRequired * scalar;
              const invItem = await tx.inventoryItem.findUnique({ where: { id: ri.inventoryItemId } });
              if (!invItem) throw new Error(`Inventory mapping missing for recipe item in ${product.name}`);

              let requiredInBaseUnit = rawQuantityToDeduct;
              if (ri.unit && invItem.unit && ri.unit.toUpperCase() !== invItem.unit.toUpperCase() && ri.unit.toUpperCase() !== 'UNIT') {
                try {
                  requiredInBaseUnit = convertMeasurement(rawQuantityToDeduct, ri.unit.toUpperCase() as ValidUnit, invItem.unit.toUpperCase() as ValidUnit).toNumber();
                } catch (convErr: any) {
                  console.warn(`[POS] Unit conversion fallback for ${invItem.name}: ${convErr.message}`);
                  requiredInBaseUnit = rawQuantityToDeduct;
                }
              }

              if (invItem.currentStock < requiredInBaseUnit) {
                throw new Error(`Out of stock: ${invItem.name}. Required: ${requiredInBaseUnit} ${invItem.unit}, Available: ${invItem.currentStock} ${invItem.unit}`);
              }

              const { fifo } = await InventoryService.recordMovement(tx, {
                itemId: ri.inventoryItemId,
                type: 'SALES_OUT',
                quantity: -rawQuantityToDeduct,
                transactionUnit: ri.unit,
                referenceType: 'ORDER',
                referenceId: order.id,
                note: `POS Sale: ${item.quantity}x ${product.name}`
              });
              const untracked = requiredInBaseUnit - (fifo?.consumedFromBatches || 0);
              lineCost += (fifo?.totalCost || 0) + (untracked > 0 ? untracked * (invItem?.costPrice || 0) : 0);
            }
          } else {
            throw new Error(`Inventory item not found for SKU ${product.sku || pName} — cannot complete this sale.`);
          }

          if (orderItem) {
            await tx.orderItem.update({
              where: { id: orderItem.id },
              data: {
                unitCost: item.quantity > 0 ? lineCost / item.quantity : 0,
                totalCost: lineCost,
              },
            });
          }
        }
      }
      const updated = await tx.order.update({
        where: { id: order.id },
        data: { inventory_deducted: true },
        include: { orderItems: { include: { product: true } }, payments: true, customer: true, invoice: true, franchise: true }
      });
      if (online.quoteOnly) throw new QuoteResult(finalTotalAmount);
      if (online.payment) {
        await tx.onlinePayment.update({ where: { id: online.payment.id }, data: { status: 'POSTED', postedAt: new Date(), problem: null, resultId: updated.id, resultNumber: updated.invoiceNum } });
      }

      return updated;
    });

    try {
      SocketService.notify('new-order', result.franchiseId, result);
    } catch (err) {
      console.error('[Socket] Failed to emit new-order (legacy)', err);
    }

    return result;
  }

  static async getAllOrders(filters: any) {
    const { counterOnly, ...where }: any = { ...filters };
    // Checkout is the only writer of this description (credit bills add a suffix).
    if (counterOnly) where.invoice = { description: { startsWith: COUNTER_BILL_DESCRIPTION } };
    if (where.search) {
      const rawSearch = String(where.search).trim();
      const cleanSearch = rawSearch.replace(/^#+/, '').trim();
      delete where.search;
      where.OR = [
        { invoiceNum: { contains: cleanSearch, mode: 'insensitive' } },
        { customerName: { contains: rawSearch, mode: 'insensitive' } },
        { customer: { name: { contains: rawSearch, mode: 'insensitive' } } },
        { id: { equals: cleanSearch } }
      ];
    }
    if (where.invoiceNum) {
      const cleanInvoice = String(where.invoiceNum).replace(/^#+/, '').trim();
      where.invoiceNum = { contains: cleanInvoice, mode: 'insensitive' };
    }
    return prisma.order.findMany({
      where,
      include: { 
        orderItems: { include: { product: true } }, 
        customer: true, 
        payments: true,
        // A receipt covering several bills is recorded here, not in payments.
        ...(counterOnly ? { invoice: { select: { allocations: { select: { amount: true, payment: { select: { status: true, isCancelled: true } } } } } } } : {})
      },
      orderBy: { createdAt: 'desc' }
    });
  }

  static async getOrderById(id: string) {
    const order = await prisma.order.findUnique({
      where: { id },
      include: {
        orderItems: { include: { product: true } },
        customer: true,
        payments: true,
        franchise: true
      }
    });
    if (!order) return null;

    // Party name resolution: Order.customerName is a point-in-time snapshot
    // (see SalesService.convertProformaToInvoice) so Orders created before
    // that field existed, or a Customer whose name changed since, still need
    // a live fallback. The `customer` relation above only ever covers
    // partyType CUSTOMER — DEALER/FRANCHISE have no FK relation on Order.
    let customerName = order.customerName || order.customer?.name || null;
    if (!customerName && order.partyId) {
      if (order.partyType === 'DEALER') {
        const dealer = await prisma.dealer.findUnique({ where: { id: order.partyId } });
        customerName = dealer?.name || null;
      } else if (order.partyType === 'FRANCHISE') {
        const franchise = await prisma.franchise.findUnique({ where: { id: order.partyId } });
        customerName = franchise?.name || null;
      }
    }

    let sourceProformaNumber: string | null = null;
    if (order.sourceProformaInvoiceId) {
      const proforma = await prisma.proformaInvoice.findUnique({
        where: { id: order.sourceProformaInvoiceId },
        select: { proformaNumber: true }
      });
      sourceProformaNumber = proforma?.proformaNumber || null;
    }

    return { ...order, customerName, sourceProformaNumber };
  }

  static async addPayment(orderId: string, data: any) {
    return this.payOrder(orderId, data.paymentMode, data.accountId);
  }

  // --- Day Closing / Settlement ---
  // Previously the "Settle" button on the frontend was a pure UI simulation
  // (setTimeout + toast, no backend call) — nothing was persisted and nothing
  // prevented settling the same business day twice. `businessDate` is always
  // computed server-side (never trusted from the client) to stop that.

  // Business day = the IST calendar day, independent of the server's own
  // timezone. Previously this used the server's local midnight: fine on an
  // IST machine, but on a UTC host (typical cloud/Docker) the "day" ran
  // 05:30 IST → 05:30 IST, so a sale made yesterday and a refund made early
  // today landed in the same Day Closing and netted to ₹0. On an IST server
  // this returns the exact same instant as before (18:30Z the previous day),
  // so existing DailySettlement.businessDate rows still match.
  // Override with BUSINESS_TZ_OFFSET_MINUTES for a non-IST business.
  private static startOfToday(now: Date = new Date()) {
    const offsetMs = Number(process.env.BUSINESS_TZ_OFFSET_MINUTES ?? 330) * 60_000;
    const local = new Date(now.getTime() + offsetMs);
    return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - offsetMs);
  }

  static async getTodaySettlement(franchiseId: string) {
    return prisma.dailySettlement.findUnique({
      where: { franchiseId_businessDate: { franchiseId, businessDate: this.startOfToday() } }
    });
  }

  static async getLatestSettlement(franchiseId: string) {
    return prisma.dailySettlement.findFirst({
      where: { franchiseId },
      orderBy: { businessDate: 'desc' }
    });
  }

  // Authoritative Day Closing numbers, computed live from the actual
  // Order/Payment tables — never from client-supplied totals. This is the
  // single source of truth both the pre-close summary screen and closeDay's
  // reconciliation check read from, so they can never disagree with each
  // other the way the old (client-aggregated, wrong-field-name) summary did.
  static async getDailySummary(franchiseId: string) {
    const businessDate = this.startOfToday();
    const nextDay = new Date(businessDate);
    nextDay.setDate(nextDay.getDate() + 1);
    const dateRange = { gte: businessDate, lt: nextDay };

    // Gross sales value: completed Orders only. CANCELLED/REFUNDED orders
    // never contributed a settled receipt and must not inflate the day's
    // reconciliation target.
    const orders = await prisma.order.findMany({
      where: { franchiseId, status: 'COMPLETED', createdAt: dateRange },
      select: {
        id: true,
        totalAmount: true,
        payments: { select: { id: true, paidAmount: true, status: true, isCancelled: true } },
        invoice: { select: { id: true, allocations: { select: { amount: true, payment: { select: { id: true, status: true, isCancelled: true } } } } } }
      }
    });
    const orderCount = orders.length;
    const grandTotal = orders.reduce((sum, o) => sum + o.totalAmount, 0);

    // Every receipt this branch took today, however it was entered: at the
    // counter, on a Sale Invoice, as Payment-In, over several invoices, or as
    // an advance. Payment.paymentMode is the source of truth for the mode
    // breakdown (Order has no payment-mode column at all). Return credits are
    // SUCCESS, not PAID: no money came in for them.
    const receipts = await prisma.payment.findMany({
      where: {
        status: 'PAID',
        isCancelled: false,
        createdAt: dateRange,
        AND: [
          { OR: [{ flow: 'IN' }, { flow: null, sourceModule: 'POS', linkedDocType: 'INVOICE' }] },
          { OR: [
            { order: { franchiseId } },
            { allocations: { some: { invoice: { order: { franchiseId } } } } },
            { orderId: null, allocations: { none: {} }, entityType: { in: ['CUSTOMER', 'DEALER'] }, account: { franchiseId } },
          ] },
        ],
        sourceModule: { not: 'TRANSFER' },
        reversalOfPaymentId: null,
      },
      select: { id: true, paymentMode: true, paidAmount: true, orderId: true, allocations: { select: { invoiceId: true, amount: true } } }
    });
    const receiptIds = new Set(receipts.map(p => p.id));

    const orderOfInvoice = new Map(orders.filter(o => o.invoice).map(o => [o.invoice!.id, o.id]));
    const todayOrderIds = new Set(orders.map(o => o.id));
    // Receipts collected today against bills from an EARLIER day, or not
    // against any bill: real money today, but not part of today's sales.
    const creditCollected = receipts.reduce((sum, p) => {
      const forToday = p.allocations.length
        ? p.allocations.filter(a => orderOfInvoice.has(a.invoiceId)).reduce((s, a) => s + a.amount, 0)
        : p.orderId && todayOrderIds.has(p.orderId) ? p.paidAmount : 0;
      return sum + Math.max(0, p.paidAmount - forToday);
    }, 0);

    // Part of today's bills with no money received today: still owed
    // (credit sales), or settled by a return credit or an earlier receipt.
    let creditOutstanding = 0;
    let settledWithoutReceipt = 0;
    for (const o of orders) {
      const settled = [
        ...o.payments.filter(p => !p.isCancelled && (p.status === 'PAID' || p.status === 'SUCCESS')).map(p => ({ id: p.id, amount: p.paidAmount || 0 })),
        ...(o.invoice?.allocations || [])
          .filter(a => !a.payment.isCancelled && (a.payment.status === 'PAID' || a.payment.status === 'SUCCESS') && !o.payments.some(p => p.id === a.payment.id))
          .map(a => ({ id: a.payment.id, amount: a.amount || 0 })),
      ];
      creditOutstanding += Math.max(0, o.totalAmount - settled.reduce((s, p) => s + p.amount, 0));
      settledWithoutReceipt += settled.filter(p => !receiptIds.has(p.id)).reduce((s, p) => s + p.amount, 0);
    }

    let cashTotal = 0, upiTotal = 0, cardTotal = 0, otherTotal = 0;
    for (const p of receipts) {
      if (p.paymentMode === 'CASH') cashTotal += p.paidAmount;
      else if (p.paymentMode === 'UPI' || p.paymentMode === 'ONLINE') upiTotal += p.paidAmount;
      else if (p.paymentMode === 'CARD') cardTotal += p.paidAmount;
      else otherTotal += p.paidAmount;
    }
    const collectionTotal = cashTotal + upiTotal + cardTotal + otherTotal;

    // Approved-return refund payouts issued the same day (see
    // SalesService.recordRefund — flow OUT, sourceModule POS, linkedDocType
    // DIRECT). These have no orderId, so they're scoped by the settling
    // account's franchise instead.
    const refundPayments = await prisma.payment.findMany({
      where: {
        sourceModule: 'POS',
        linkedDocType: 'DIRECT',
        OR: [{ flow: 'OUT' }, { flow: null }],
        status: 'PAID',
        isCancelled: false,
        createdAt: dateRange,
        account: { franchiseId }
      },
      select: { paidAmount: true, paymentMode: true }
    });
    const cashRefundTotal = refundPayments.reduce((sum, p) => sum + (p.paymentMode === "CASH" ? p.paidAmount : 0), 0);
    const refundTotal = refundPayments.reduce((sum, p) => sum + p.paidAmount, 0);
    const netTotal = collectionTotal - refundTotal;
    const expectedCollection = grandTotal - creditOutstanding - settledWithoutReceipt + creditCollected;

    return {
      businessDate,
      orderCount,
      grandTotal,
      cashTotal,
      upiTotal,
      cardTotal,
      otherTotal,
      collectionTotal,
      refundTotal,
      cashRefundTotal,
      netTotal,
      creditOutstanding,
      creditCollected,
      // Expected receipts = today's gross sales − what was left on credit +
      // credit from earlier days collected today. (Before credit sales
      // existed this was simply collectionTotal === grandTotal.)
      expectedCollection,
      reconciled: Math.abs(collectionTotal - expectedCollection) < 0.01
    };
  }

  static async closeDay(franchiseId: string, closedBy?: string, drawer?: { openingCash: number; countedCash: number }) {
    if (drawer && ![drawer.openingCash, drawer.countedCash].every(v => Number.isFinite(v) && v >= 0 && Number(v.toFixed(2)) === v)) {
      throw new Error('Enter non-negative opening and counted cash to two decimal places.');
    }
    const summary = await this.getDailySummary(franchiseId);

    const existing = await prisma.dailySettlement.findUnique({
      where: { franchiseId_businessDate: { franchiseId, businessDate: summary.businessDate } }
    });
    if (existing) throw new Error('Business day already settled.');

    if (!summary.reconciled) {
      throw new Error(
        `Settlement mismatch detected. Payment mode total ₹${summary.collectionTotal.toFixed(2)} does not match expected collection ₹${summary.expectedCollection.toFixed(2)}.`
      );
    }

    return prisma.dailySettlement.create({
      data: {
        franchiseId,
        businessDate: summary.businessDate,
        cashTotal: summary.cashTotal,
        upiTotal: summary.upiTotal,
        cardTotal: summary.cardTotal,
        otherTotal: summary.otherTotal,
        grandTotal: summary.grandTotal,
        refundTotal: summary.refundTotal,
        cashRefundTotal: summary.cashRefundTotal,
        openingCash: drawer?.openingCash,
        countedCash: drawer?.countedCash,
        netTotal: summary.netTotal,
        orderCount: summary.orderCount,
        closedBy
      }
    });
  }
}
