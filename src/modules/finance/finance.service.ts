import { randomUUID } from 'node:crypto';
function formatReferenceType(ref: string): string {
  if (!ref) return '—';
  return ref.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, c => c.toUpperCase());
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Only shorten a reference when it's a raw internal id (a UUID). A real business
// reference (invoice/bill/return number, already human-readable) must pass through
// unmodified — slicing it truncates the number itself (e.g. "PR-2026-00003" -> "PR-2026-").
function formatVoucherRef(referenceId?: string | null): string {
  if (!referenceId) return '—';
  return UUID_PATTERN.test(referenceId) ? referenceId.slice(0, 8).toUpperCase() : referenceId;
}

function applyStatementSearch<T extends { particular: string; voucherNo: string }>(entries: T[], search?: string): T[] {
  if (!search || !search.trim()) return entries;
  const q = search.trim().toLowerCase();
  return entries.filter(e => e.particular.toLowerCase().includes(q) || e.voucherNo.toLowerCase().includes(q));
}

// Shared party identity resolution — the same rule across every "party"
// report in this file: customerId first (a real Customer), then
// partyType+partyId (Dealer/Franchise — Order.partyId is a loose reference,
// not a Prisma relation, so display names are batch-resolved separately via
// batchResolvePartyNames), and a honestly-labeled WALK_IN bucket for anything
// with no resolvable identity. Never group by customerName/phone/a shared
// placeholder string, and never merge different party types into one row.
type ResolvedPartyType = 'CUSTOMER' | 'DEALER' | 'FRANCHISE' | 'VENDOR' | 'WALK_IN';
type ResolvedParty = { key: string; partyType: ResolvedPartyType; partyId: string | null; partyName: string; phoneNo: string };

function resolveOrderParty(o: { customerId: string | null; customer: { name: string; phone: string | null } | null; customerName: string | null; partyType: string | null; partyId: string | null }): ResolvedParty {
  if (o.customerId) {
    return { key: `CUSTOMER:${o.customerId}`, partyType: 'CUSTOMER', partyId: o.customerId, partyName: o.customer?.name || o.customerName || 'Customer', phoneNo: o.customer?.phone || '—' };
  }
  if (o.partyType === 'DEALER' && o.partyId) {
    return { key: `DEALER:${o.partyId}`, partyType: 'DEALER', partyId: o.partyId, partyName: '', phoneNo: '—' };
  }
  if (o.partyType === 'FRANCHISE' && o.partyId) {
    return { key: `FRANCHISE:${o.partyId}`, partyType: 'FRANCHISE', partyId: o.partyId, partyName: '', phoneNo: '—' };
  }
  return { key: 'WALK_IN', partyType: 'WALK_IN', partyId: null, partyName: 'Walk-in / Unattributed', phoneNo: '—' };
}

// A vendor purchase is never keyed by vendor.name (that's exactly the bug
// that let a Vendor's purchase total merge onto an unrelated Customer/
// Franchise row sharing the same name) — always vendor.id, in its own
// VENDOR:<id> namespace so it can never collide with any other party type.
function resolveVendorParty(vendorId: string, vendorName: string): ResolvedParty {
  return { key: `VENDOR:${vendorId}`, partyType: 'VENDOR', partyId: vendorId, partyName: vendorName, phoneNo: '—' };
}

// Resolves a ReturnOrder to the same party a sale would resolve to, so a
// return nets against the correct bucket: its own customerId/dealerId/
// franchiseId when set (a standalone return), otherwise via its linked POS
// order. Also returns the operating franchiseId (for scope filtering) where
// it can be determined — SalesOrder carries no franchiseId at all, so a
// return linked only to one is counted unconditionally rather than dropped.
function resolveReturnParty(ret: {
  customerId: string | null; dealerId: string | null; franchiseId: string | null;
  customer: { name: string; phone: string | null } | null;
  posOrder: { franchiseId: string | null; partyType: string | null; partyId: string | null; customerId: string | null; customerName: string | null; customer: { name: string; phone: string | null } | null } | null;
}): { resolved: ResolvedParty; operatingFranchiseId: string | undefined } {
  if (ret.customerId || ret.dealerId || ret.franchiseId) {
    return {
      resolved: resolveOrderParty({
        customerId: ret.customerId, customer: ret.customer, customerName: null,
        partyType: ret.dealerId ? 'DEALER' : ret.franchiseId ? 'FRANCHISE' : null,
        partyId: ret.dealerId || ret.franchiseId || null
      }),
      operatingFranchiseId: ret.posOrder?.franchiseId || undefined
    };
  }
  if (ret.posOrder) {
    return { resolved: resolveOrderParty(ret.posOrder), operatingFranchiseId: ret.posOrder.franchiseId || undefined };
  }
  return { resolved: { key: 'WALK_IN', partyType: 'WALK_IN', partyId: null, partyName: 'Walk-in / Unattributed', phoneNo: '—' }, operatingFranchiseId: undefined };
}

// Batch-resolves display names/phones for DEALER and FRANCHISE buckets —
// can't come from an `include` on Order (Order.partyId has no Prisma
// relation to join through) — mutating the buckets in place.
async function batchResolvePartyNames(buckets: Iterable<{ partyType: ResolvedPartyType; partyId: string | null; partyName: string; phoneNo: string }>) {
  const list = Array.from(buckets);
  const dealerIds = list.filter(b => b.partyType === 'DEALER').map(b => b.partyId!).filter(Boolean);
  const franchiseIds = list.filter(b => b.partyType === 'FRANCHISE').map(b => b.partyId!).filter(Boolean);
  const [dealers, franchises] = await Promise.all([
    dealerIds.length ? prisma.dealer.findMany({ where: { id: { in: dealerIds } }, select: { id: true, name: true, phone: true } }) : Promise.resolve([] as any[]),
    franchiseIds.length ? prisma.franchise.findMany({ where: { id: { in: franchiseIds } }, select: { id: true, name: true, contactNum: true } }) : Promise.resolve([] as any[])
  ]);
  const dealerNameMap = new Map(dealers.map(d => [d.id, d]));
  const franchiseNameMap = new Map(franchises.map(f => [f.id, f]));
  for (const bucket of list) {
    if (bucket.partyType === 'DEALER' && bucket.partyId) {
      const d = dealerNameMap.get(bucket.partyId);
      bucket.partyName = d?.name || 'Dealer';
      bucket.phoneNo = d?.phone || '—';
    } else if (bucket.partyType === 'FRANCHISE' && bucket.partyId) {
      const f = franchiseNameMap.get(bucket.partyId);
      bucket.partyName = f?.name || 'Franchise';
      bucket.phoneNo = f?.contactNum || '—';
    }
  }
}

// Human-friendly display label for a grouping/summary view (Sale & Purchase
// By Party Group) — a legibility layer only; the underlying grouping key
// stays the authoritative ResolvedPartyType, never this string.
function partyTypeGroupLabel(partyType: ResolvedPartyType): string {
  switch (partyType) {
    case 'CUSTOMER': return 'Customers';
    case 'DEALER': return 'Dealers';
    case 'FRANCHISE': return 'Franchises';
    case 'VENDOR': return 'Vendors';
    case 'WALK_IN': return 'Walk-in / Unattributed';
  }
}

// Epsilon-safe rounding to cents — avoids float artifacts like 251.69699999999998
// showing up in a report instead of 251.70. Same pattern the frontend currency
// formatter already uses; applied here so a value that leaves the service is
// already reconciled to the cent, not just at render time.
function roundCents(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

// The authoritative per-line COGS resolution, shared by getProfitAndLoss and
// getPartyProfitLoss so the two reports can never silently diverge on what a
// sale actually cost:
//   1. OrderItem.totalCost — the real FIFO/production cost frozen at sale time
//      (see pos.service.ts). Always preferred; never recomputed from today's
//      live cost, which would re-cost old, already-booked sales.
//   2. Recipe-based cost — sum of ingredient costPrice (or first vendor price)
//      x quantity, scaled to the sold quantity.
//   3. InventoryItem.costPrice by SKU — direct-product average purchase cost.
//   4. Genuinely unavailable — no frozen cost, no recipe, no matching
//      InventoryItem row at all. Returns cost 0 (matching the pre-existing
//      getProfitAndLoss behavior, so extracting this changes nothing there)
//      but reports the source as UNAVAILABLE so a caller that needs to know
//      the difference between "real zero" and "no cost data" can.
// Deliberately never falls back to Product.basePrice — that's a selling
// price, not a cost, and using it inflates every item's apparent margin to
// (price - price) = 0 whenever the real cost is unknown.
/** Fixes each line's cost from the stock movements that already took its goods out. Lines whose issue is not found stay open. */
async function setCostFromIssue(tx: any, lines: Array<{ id: string; productId: string; quantity: number; unit: string }>, refs: Array<{ referenceType: string; referenceId: string }>) {
  if (!refs.length) return;
  const moves = await tx.stockMovement.findMany({
    where: { OR: refs, quantity: { lt: 0 } },
    select: { itemId: true, quantity: true, baseQty: true, unitCost: true, item: { select: { sku: true } } },
  });
  for (const line of lines) {
    const product = await tx.product.findUnique({ where: { id: line.productId }, select: { sku: true } });
    const own = moves.filter((m: any) => product?.sku && m.item?.sku === product.sku);
    const issued = own.reduce((s: number, m: any) => s + Math.abs(m.baseQty ?? m.quantity), 0);
    if (!(issued > 0) || !(line.quantity > 0)) continue;
    const unitCost = own.reduce((s: number, m: any) => s + Math.abs(m.baseQty ?? m.quantity) * (m.unitCost || 0), 0) / issued;
    const { requiredBaseQty } = await InventoryService.convertUnitToBase(own[0].itemId, line.unit || 'NONE', line.quantity, tx);
    const totalCost = unitCost * requiredBaseQty;
    await tx.orderItem.update({ where: { id: line.id }, data: { totalCost, unitCost: totalCost / line.quantity } });
  }
}

function resolveOrderItemCost(
  item: { totalCost?: number | null; quantity: number; product?: any },
  invItemMap: Map<string, any>
): { cost: number; source: 'FROZEN' | 'RECIPE' | 'INVENTORY_SKU' | 'UNAVAILABLE' } {
  if (item.totalCost !== null && item.totalCost !== undefined) {
    return { cost: item.totalCost, source: 'FROZEN' };
  }
  const product = item.product;
  if (product?.recipe) {
    let cost = 0;
    const scalar = item.quantity / product.recipe.yieldQty;
    for (const ri of product.recipe.recipeItems) {
      const qtyUsed = ri.quantityRequired * scalar;
      const costPerUnit = ri.inventoryItem?.costPrice || ri.inventoryItem?.vendors?.[0]?.price || 0;
      cost += qtyUsed * costPerUnit;
    }
    return { cost, source: 'RECIPE' };
  }
  const invItem = product ? invItemMap.get(product.sku || '') : undefined;
  if (invItem) {
    return { cost: item.quantity * (invItem.costPrice || 0), source: 'INVENTORY_SKU' };
  }
  return { cost: 0, source: 'UNAVAILABLE' };
}
import { assertBillablePrice, resolvePartyChannel, assertChannelPrice, resolveSellingPrice } from '../../utils/selling-price.util';
import { InvoiceFulfilmentService } from '../sales/invoice-fulfilment.service';
import { resolveSkuPriceMaster } from '../../utils/sku-pricing';
import prisma from '../../lib/prisma';
import SocketService from '../../lib/socket';
import { AccountService } from './account.service';
import { POSService } from '../pos/pos.service';
import { FranchiseService } from '../franchise/franchise.service';
import { InventoryService } from '../inventory/inventory.service';
import { LotPricingService, scopeWhere } from '../sales/lot-pricing.service';
import { assertChallanQuantities, challanIssueRefs } from '../sales/stock-issue.util';
import { FranchiseOrder, ItemCategory, PaymentMode, LedgerType, FranchiseLedgerRefType } from '@prisma/client';
import { PaymentValidationError } from '../../utils/errors';
import { splitGstAmount, computeGstUtilization, requirePlaceOfSupply, resolvePlaceOfSupply, resolveSellerStatesFor } from '../../utils/gst-tax.util';
import { isLotExpired } from '../inventory/lot-eligibility';
import { writeAuditLog, AuditActor } from '../../lib/audit-log';
import { AppError } from '../../middleware/error.middleware';
import { creditNotesOf, debitNotesWhere, gstBooks, GstBooks, gstPartiesFor, inwardFromHq, sumNotes } from './gst-registration';
import { assertCanActOnFranchise, ownerKeyOf, requirePositiveAmount, isSuperAdmin, ActingUser } from '../../utils/ownership.util';
import { resolvePaymentFlow, isPostedPayment } from './payment-flow';
import { takeOnlineOrderForBilling } from '../online-store/online-order-billing';
import { booksWhere, vendorBalances } from './books-scope';
import { ledgerOrigins, ledgerSide } from '../../utils/ledger-totals.util';
import { nextFreeNumber } from '../../utils/free-number.util';
import { lockVendor, postVendorLedger, readBillOutstanding, syncVendorSettlement } from '../procurement/vendor-settlement';
import { applyInvoiceReceiptToOrder, freeOrderStockForBilling, franchiseOrderOfInvoice, matchOrderToInvoice, postFranchiseLedger, syncFranchiseOrderPaid } from '../franchise/franchise-order-billing';
import { documentIdForSubmission } from '../../utils/submission-key.util';
import { operationKind, VERIFIED_ONLINE } from './operation-accounts';


// Shared Category Resolver
// The correct category must check InventoryItem.category first (for actual raw material/purchases),
// falling back to Product.category if it's a finished good sold via Order.
function resolveCategory(item: any): string {
  if (item?.inventoryItem?.category) return item.inventoryItem.category;
  if (item?.product?.category) return item.product.category;
  if (item?.category) return item.category;
  return 'Uncategorized';
}

// Stock Movement Direction Mapper
// Exhaustive mapping based on Prisma StockMovementType enum
function getStockMovementDirection(type: string, quantity: number): 'IN' | 'OUT' {
  switch (type) {
    case 'PURCHASE_IN':
    case 'PRODUCTION_IN':
    case 'TRANSFER_IN':
    case 'RECALL_RETURN_IN':
    case 'RETURN_QUARANTINE_IN':
    case 'SALES_RETURN_IN':
      return 'IN';
      
    case 'PRODUCTION_OUT':
    case 'SALES_OUT':
    case 'WASTE_OUT':
    case 'TRANSFER_OUT':
    case 'RETURN_OUT':
      return 'OUT';
      
    case 'ADJUSTMENT':
      return quantity >= 0 ? 'IN' : 'OUT';
      
    default:
      console.warn(`[FinanceService] Unmapped StockMovementType encountered: ${type}`);
      return 'OUT'; // Fail safe or explicit default, but warned for dev attention
  }
}

function parseInclusiveDates(startDate?: string | Date, endDate?: string | Date): { start?: Date; end?: Date } {
  let start: Date | undefined = undefined;
  let end: Date | undefined = undefined;
  if (startDate) {
    start = new Date(startDate);
  }
  if (endDate) {
    end = new Date(endDate);
    // A bare "YYYY-MM-DD" (what every <input type="date"> sends) always
    // parses as UTC midnight, per spec, regardless of server timezone.
    // This must use the UTC accessors, not the local ones: on a server
    // whose local timezone isn't UTC (this one runs in Asia/Calcutta,
    // UTC+5:30), end.getHours() reads back 5, never 0, so the bump below
    // silently never fired — `end` stayed pinned at UTC midnight (5:30 AM
    // IST) instead of end-of-day, cutting every report's "today" filter
    // off a few hours after it started and hiding the rest of the day's
    // real transactions (confirmed against INV-2026-00001..00008, all
    // created well after UTC midnight on their own calendar day).
    if (end.getUTCHours() === 0 && end.getUTCMinutes() === 0 && end.getUTCSeconds() === 0 && end.getUTCMilliseconds() === 0) {
      end.setUTCHours(23, 59, 59, 999);
    }
  }
  return { start, end };
}

// Builds a Prisma date-range filter where `endDate` covers the whole day
// (up to 23:59:59.999 of that date) rather than cutting off at 00:00:00.
function buildCreatedAtFilter(startDate?: string | Date, endDate?: string | Date): { createdAt?: { gte?: Date; lte?: Date } } {
  if (!startDate && !endDate) return {};
  const { start, end } = parseInclusiveDates(startDate, endDate);
  const range: { gte?: Date; lte?: Date } = {};
  if (start) range.gte = start;
  if (end) range.lte = end;
  return { createdAt: range };
}

// VendorInvoice (Purchase Bill) date filter, for GST reporting purposes.
// A Purchase Bill's real GST/reporting date is its own `billDate` — the
// date the bill actually carries — not `createdAt` (when the DB row
// happened to be inserted, which can be a different day than the bill's
// own date, e.g. a bill entered a day late). Falls back to `createdAt`
// only for the rare row where `billDate` was never set, mirroring the
// same fallback already used when displaying a bill's date
// (`inv.billDate || inv.createdAt`) — filtering must agree with display.
function buildBillDateFilter(startDate?: string | Date, endDate?: string | Date): any {
  if (!startDate && !endDate) return {};
  const { start, end } = parseInclusiveDates(startDate, endDate);
  const range: { gte?: Date; lte?: Date } = {};
  if (start) range.gte = start;
  if (end) range.lte = end;
  return {
    OR: [
      { billDate: range },
      { billDate: null, createdAt: range }
    ]
  };
}

function normalizeReportFilters(param1?: any, param2?: any, param3?: any, param4?: any): {
  franchiseId?: string;
  startDate?: string | Date;
  endDate?: string | Date;
  category?: string;
  extra?: any;
} {
  if (typeof param1 === 'object' && param1 !== null && !(param1 instanceof Date)) {
    return {
      franchiseId: typeof param1.franchiseId === 'string' ? param1.franchiseId : undefined,
      startDate: param1.startDate || param1.fromDate,
      endDate: param1.endDate || param1.toDate,
      category: param1.category || param2,
      extra: param1
    };
  }
  return {
    franchiseId: typeof param1 === 'string' ? param1 : undefined,
    startDate: param2,
    endDate: param3,
    category: param4
  };
}

// A Tax Invoice (orderType 'TAX_INVOICE') is legally final at issuance — its
// GST liability exists regardless of downstream fulfillment status (nothing
// in this codebase ever moves a TAX_INVOICE order's status off PENDING; see
// sales.service.ts convertProformaToInvoice). A POS/walk-in order (any other
// orderType) is only final once COMPLETED/REFUNDED, same as before. CANCELLED
// is never final for either.
/** `where` on Order: sales made under the registration. */
const saleBooks = (books: GstBooks) => books.all ? {} : { franchiseId: books.branchId ?? books.hqId ?? '__NO_HQ__' };

function finalSaleWhere(extra: Record<string, any> = {}) {
  return {
    ...extra,
    OR: [
      { orderType: 'TAX_INVOICE', status: { not: 'CANCELLED' as any } },
      { orderType: { not: 'TAX_INVOICE' }, status: { in: ['COMPLETED', 'REFUNDED'] as any } }
    ]
  };
}


/**
 * Effective date of a payment. Backdating is allowed only within
 * PAYMENT_BACKDATE_MAX_DAYS (default 31) and never into the future; every
 * backdated payment is audited. (Controllers additionally strip the date for
 * non-HQ users.) Returns undefined for "now".
 */
export const PAYMENT_BACKDATE_MAX_DAYS = (() => {
  const n = Number(process.env.PAYMENT_BACKDATE_MAX_DAYS ?? 31);
  return Number.isFinite(n) && n >= 0 ? n : 31;
})();
export function resolvePaymentDate(value: unknown): Date | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const d = value instanceof Date ? value : new Date(value as any);
  if (isNaN(d.getTime())) throw new AppError('Invalid payment date.', 400);
  const now = Date.now();
  if (d.getTime() > now + 5 * 60 * 1000) throw new AppError('Payment date cannot be in the future.', 400);
  if (d.getTime() < now - PAYMENT_BACKDATE_MAX_DAYS * 24 * 60 * 60 * 1000) {
    throw new AppError(`Payment date cannot be more than ${PAYMENT_BACKDATE_MAX_DAYS} days in the past.`, 400);
  }
  return d;
}

/**
 * Invoice Date (yyyy-mm-dd, India) → the moment to save it at. Today or blank →
 * undefined, meaning now. Same limits as a backdated payment. The end of the day
 * is used so that the oldest allowed day is allowed for the whole of today.
 */
export function resolveInvoiceDate(value: unknown): Date | undefined {
  const raw = String(value ?? '').trim();
  if (!raw) return undefined;
  const day = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(`${raw}T23:59:00+05:30`) : new Date(NaN);
  if (isNaN(date.getTime()) || day(date) !== raw) throw new AppError(`Invoice Date "${raw}" is not a valid date. Use DD/MM/YYYY.`, 400);
  const today = day(new Date());
  if (raw > today) throw new AppError('Invoice Date cannot be in the future.', 400);
  if (raw === today) return undefined;
  try { return resolvePaymentDate(date); } catch (e: any) { throw new AppError(e.message.replace('Payment date', 'Invoice Date'), 400); }
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** Carries a checked, unsaved invoice out of its rolled-back transaction. */
class DryRunResult extends Error {
  constructor(readonly invoice: any) { super('dry run'); Object.setPrototypeOf(this, new.target.prototype); }
}

/** How money moves on an account of this type (BANK is an account type, not a payment mode). */
const modeOfAccount = (type: string): any => (type === 'BANK' ? 'BANK_TRANSFER' : type);

/** The screens send "BANK TRANSFER"; the stored value is BANK_TRANSFER. */
function expensePaymentMode(mode: unknown): PaymentMode {
  const key = String(mode || 'CASH').trim().toUpperCase().replace(/\s+/g, '_');
  const value = key === 'BANK' ? 'BANK_TRANSFER' : key;
  if (!(value in PaymentMode)) throw new AppError(`Unknown payment mode "${mode}".`, 400);
  return value as PaymentMode;
}

export class FinanceService {
  /**
   * Automatically generate an Invoice for a completed order
   */
  static async createInvoiceFromOrder(orderId: string, externalTx?: any) {
    const run = async (tx: any) => {
      const order = await tx.order.findUnique({
        where: { id: orderId }
      });

      if (!order) throw new Error('Order not found');

      // 1. Calculate Tax & Final Amount directly from authoritative order record
      const subTotal = order.subTotal;
      const taxAmount = order.taxAmount ?? Number((subTotal * 0.05).toFixed(2));
      const finalAmount = order.totalAmount ?? (subTotal + taxAmount);
      // Paid status comes from actual money only: a COMPLETED (served) order
      // is not a paid one — this used to mark every completed order's invoice
      // PAID, hiding the receivable.
      const invoiceStatus = order.paymentStatus === 'PAID' ? 'PAID' : order.paymentStatus === 'PARTIAL' ? 'PARTIAL' : 'UNPAID';

      // 2. Create Invoice
      const invoice = await tx.invoice.upsert({
        where: { orderId },
        update: {
          totalAmount: subTotal,
          taxAmount: taxAmount,
          finalAmount: finalAmount,
          status: invoiceStatus
        },
        create: {
          orderId,
          totalAmount: subTotal,
          taxAmount: taxAmount,
          finalAmount: finalAmount,
          status: invoiceStatus
        }
      });

      // 3. Link existing payments to this invoice (if any)
      await tx.payment.updateMany({
        where: { orderId },
        data: { invoiceId: invoice.id }
      });

      return invoice;
    };

    return externalTx ? run(externalTx) : prisma.$transaction(run);
  }

  /**
   * Automatically log an Expense when a Purchase is received
   */
  static async recordExpenseFromPurchase(poId: string) {
    const po = await prisma.procurementOrder.findUnique({
      where: { id: poId },
      include: { vendor: true }
    });

    if (!po) throw new Error('Purchase Order not found');

    return prisma.expense.create({
      data: {
        category: 'RAW_MATERIAL_PURCHASE',
        amount: po.totalAmount,
        description: `Purchase from ${po.vendor.name} (PO: ${po.id})`,
        purchaseOrderId: po.id
      }
    });
  }

  /**
   * Comprehensive Financial Reports (Reports → Profit & Loss)
   * Delegates to getProfitAndLoss so both this and the `detailed=true`
   * endpoint variant return the same fully-populated shape (revenue, cogs,
   * purchase, tax, grossProfit, expenses, netProfit) instead of the two
   * diverging, partially-empty objects this used to compute separately.
   */
  static async getFinancialReport(filters: { franchiseId?: string; startDate?: Date; endDate?: Date }) {
    return this.getProfitAndLoss(filters);
  }

  /**
   * Profit & Loss with COGS logic
   */
  static async getProfitAndLoss(filters: { franchiseId?: string; startDate?: Date; endDate?: Date }) {
    const { start, end } = parseInclusiveDates(filters.startDate, filters.endDate);
    const dateQuery = {
      ...(start || end ? {
        gte: start,
        lte: end
      } : {})
    };

    const books = await booksWhere(filters.franchiseId);

    // 1. Revenue — a sale counts from the day it is invoiced, paid or not (the
    // same sales as the Sales and GST reports). Money still to come is in the
    // customer's balance, not missing from the profit.
    const sales = await prisma.invoice.findMany({
      where: {
        status: { not: 'CANCELLED' },
        ...(start || end ? { createdAt: dateQuery } : {}),
        order: finalSaleWhere(filters.franchiseId ? { franchiseId: filters.franchiseId } : {})
      },
      include: { order: { include: { orderItems: { include: { product: { include: { recipe: { include: { recipeItems: { include: { inventoryItem: { include: { vendors: true } } } } } } } } } } } } }
    });

    // Fetch all inventory items for mapping
    const inventoryItems = await prisma.inventoryItem.findMany({ where: books });
    const invItemMap = new Map(inventoryItems.map(i => [i.sku, i]));

    let totalRevenue = 0;
    let totalCOGS = 0;
    let totalOutputTax = 0;

    for (const inv of sales) {
      if (!inv.order) continue;
      // Tax-exclusive net sales revenue (subTotal before tax)
      const subTotalRevenue = (inv.totalAmount !== undefined && inv.totalAmount !== null && inv.totalAmount > 0)
        ? inv.totalAmount
        : (inv.finalAmount - (inv.taxAmount || 0));
      totalRevenue += subTotalRevenue;
      totalOutputTax += inv.taxAmount || 0;
      for (const item of inv.order.orderItems) {
        // See resolveOrderItemCost's own doc comment for the full preference
        // order (frozen sale-time cost -> recipe -> InventoryItem by SKU).
        // Extracted so getPartyProfitLoss can never silently diverge from
        // this calculation — behavior here is unchanged.
        totalCOGS += resolveOrderItemCost(item, invItemMap).cost;
      }
    }

    // 1b. Return reversals — a completed return must reduce both revenue and
    // COGS for the period it happened in, or P&L silently overstates both
    // (and everything downstream: Balance Sheet net income, Dashboard Net
    // Profit). Two return-financial fields already exist for exactly this,
    // computed once at return-creation time and never re-derived here:
    //   - ReturnItem.taxableValue: tax-EXCLUSIVE reversal, the same basis as
    //     the tax-exclusive `subTotalRevenue` accumulated above — NOT
    //     refundAmount/totalAmount, which are tax-INCLUSIVE (what's actually
    //     paid back to the customer, a different figure).
    //   - ReturnItem.costReversal: the exact historical FIFO cost being
    //     reversed (proven to sum to the original sale's full COGS across
    //     disjoint partial returns) — NOT re-derived from any StockMovement
    //     or InventoryItem.costPrice.
    // Scope: only APPROVED/COMPLETED returns count (matches the existing
    // GST/credit-note aggregation convention and the financial-integrity
    // test) — PENDING (not yet approved) and REJECTED must not move P&L.
    // Period: filtered on the RETURN's own createdAt (like Expenses above
    // are filtered on Expense.date, independent of some other event's
    // date) — a return is booked in the period it actually happened in, not
    // retroactively reopening the original sale's period.
    // costReversal can be null (Case C / PROVENANCE_UNAVAILABLE — no
    // original outbound stock movement could be traced, e.g. a
    // Quotation/SalesOrder/Proforma conversion with no real inventory
    // deduction); Prisma's _sum simply skips nulls, so COGS is only reduced
    // by what's genuinely known, never fabricated.
    const returnReversals = await prisma.returnItem.aggregate({
      where: {
        return: {
          status: { in: ['APPROVED', 'COMPLETED'] },
          ...(start || end ? { createdAt: dateQuery } : {}),
          ...(filters.franchiseId ? { franchiseId: filters.franchiseId } : {})
        }
      },
      _sum: { taxableValue: true, costReversal: true }
    });
    const totalReturnRevenue = returnReversals._sum.taxableValue || 0;
    const totalReturnCOGS = returnReversals._sum.costReversal || 0;
    totalRevenue -= totalReturnRevenue;
    totalCOGS -= totalReturnCOGS;

    // 2. Purchases — the actually recognized liability (VendorInvoice),
    // whose amount/cgst/sgst/igst are derived from the GRN's actual price
    // via VendorInvoiceService.computeCommercialsFromPO + recognizeLiability
    // — not ProcurementOrder.totalAmount, which is only ever the PO's
    // ordered commitment and never reflects a GRN price override. Same
    // vendorInvoice-aggregate + buildBillDateFilter pattern already used by
    // GSTR-2/GSTR-3B/GSTR-9 for the identical reason (see those below), so
    // this report now agrees with GST reporting on what "Purchase" means.
    // A PO with no VendorInvoice yet (never received/billed) correctly
    // contributes ₹0 here, instead of counting its full ordered value as an
    // already-incurred purchase.
    const purchaseAggregate = await prisma.vendorInvoice.aggregate({
      where: {
        procurementOrder: { ...books, status: { not: 'CANCELLED' } },
        ...buildBillDateFilter(filters.startDate, filters.endDate)
      },
      _sum: { amount: true, cgst: true, sgst: true, igst: true }
    });
    const totalPurchases = purchaseAggregate._sum.amount || 0;
    const totalInputTax = (purchaseAggregate._sum.cgst || 0) + (purchaseAggregate._sum.sgst || 0) + (purchaseAggregate._sum.igst || 0);

    // 3. Expenses
    const expenses = await prisma.expense.aggregate({
      where: {
        ...(start || end ? { date: dateQuery } : {}),
        ...books,
        isCancelled: false
      },
      _sum: { amount: true }
    });

    const totalExpenses = expenses._sum.amount || 0;
    const grossProfit = totalRevenue - totalCOGS;

    return {
      revenue: totalRevenue,
      cogs: totalCOGS,
      // Informational only — already netted into revenue/cogs above, not an
      // additional adjustment a caller needs to apply.
      returnRevenue: totalReturnRevenue,
      returnCOGS: totalReturnCOGS,
      purchase: totalPurchases,
      taxPayable: totalOutputTax,
      taxReceivable: totalInputTax,
      tax: totalOutputTax,
      grossProfit: grossProfit,
      expenses: totalExpenses,
      netProfit: grossProfit - totalExpenses,
      period: { franchiseId: filters.franchiseId, startDate: start, endDate: end }
    };
  }

  /**
   * Generates a list of all inventory stock items with their stock value
   * calculated using their average purchase cost (costPrice).
   */
  static async getInventoryValuationReport(franchiseId?: string) {
    const items = await prisma.inventoryItem.findMany({
      where: await booksWhere(franchiseId),
      orderBy: { name: 'asc' }
    });

    let totalStockValue = 0;
    const reportItems = items.map(item => {
      const stockInHand = item.currentStock || 0;
      const unitCost = item.costPrice || 0;
      const stockValue = stockInHand * unitCost;
      totalStockValue += stockValue;

      return {
        id: item.id,
        name: item.name,
        sku: item.sku,
        hsn: item.hsnCode,
        unit: item.unit,
        stockInHand,
        unitCost,
        stockValue
      };
    });

    // Calculate share of total value
    const itemsWithShare = reportItems.map(item => ({
      ...item,
      shareOfTotalValue: totalStockValue > 0 ? (item.stockValue / totalStockValue) * 100 : 0
    }));

    return {
      summary: {
        totalItemsCount: items.length,
        totalStockValue
      },
      items: itemsWithShare
    };
  }

  /**
   * Comprehensive Ledger Summary for Reports
   */
  static async getLedgerSummary(filters: { franchiseId?: string; startDate?: Date; endDate?: Date }) {
    const dateQuery = {
      ...(filters.startDate || filters.endDate ? { gte: filters.startDate, lte: filters.endDate } : {})
    };

    const [invoiced, collected, expenseBilled, expensePaid] = await Promise.all([
      // 1. Total Invoiced (Accrual)
      prisma.invoice.aggregate({
        where: { ...(filters.startDate || filters.endDate ? { createdAt: dateQuery } : {}), order: filters.franchiseId ? { franchiseId: filters.franchiseId } : undefined },
        _sum: { finalAmount: true },
        _count: { id: true }
      }),
      // 2. Total Collected (Cash)
      prisma.payment.aggregate({
        where: {
          entityType: 'CUSTOMER',
          status: 'PAID',
          ...(filters.startDate || filters.endDate ? { createdAt: dateQuery } : {}),
          order: filters.franchiseId ? { franchiseId: filters.franchiseId } : undefined
        },
        _sum: { paidAmount: true }
      }),
      // 3. Total Expense Billed (Accrual)
      prisma.expense.aggregate({
        where: { ...(filters.startDate || filters.endDate ? { date: dateQuery } : {}), franchiseId: filters.franchiseId },
        _sum: { amount: true },
        _count: { id: true }
      }),
      // 4. Total Expense Paid (Cash)
      prisma.payment.aggregate({
        where: {
          sourceModule: 'EXPENSE',
          status: 'PAID',
          ...(filters.startDate || filters.endDate ? { createdAt: dateQuery } : {}),
          ...(filters.franchiseId ? { account: { franchiseId: filters.franchiseId } } : {}),
        },
        _sum: { paidAmount: true }
      })
    ]);

    const totalInvoiced = invoiced._sum?.finalAmount || 0;
    const totalCollected = collected._sum?.paidAmount || 0;
    const totalExpBilled = expenseBilled._sum?.amount || 0;
    const totalExpPaid = expensePaid._sum?.paidAmount || 0;

    return {
      invoices: {
        count: invoiced._count.id,
        total: totalInvoiced,
        received: totalCollected,
        due: Math.max(0, totalInvoiced - totalCollected)
      },
      expenses: {
        count: expenseBilled._count.id,
        total: totalExpBilled,
        paid: totalExpPaid,
        due: Math.max(0, totalExpBilled - totalExpPaid)
      },
      generatedAt: new Date()
    };
  }

  static async getCashFlow(franchiseId?: string | null) {
    // Reuse AccountService.getAccounts — the exact source of truth the
    // Bank Accounts page already reads correctly — instead of re-querying
    // `prisma.account` with a literal `franchiseId: null` filter. That
    // literal-null query silently returned zero rows for SUPER_ADMIN/HQ
    // callers (the common case, since neither this endpoint nor its
    // frontend caller ever pass a franchiseId), because Account rows are
    // stored under the real HQ franchise id (see AccountService.getAccounts'
    // "literal-HQ-id convention" note), never franchiseId: null. That
    // mismatch — not bad type classification — is why every summary card
    // here showed ₹0 while Bank Accounts, which resolves the same `null`
    // input to the real HQ id first, showed correct balances.
    const accounts = await AccountService.getAccounts(franchiseId);

    const totalCash = accounts.filter(a => a.type === 'CASH').reduce((s, a) => s + a.balance, 0);
    const totalBank = accounts.filter(a => a.type === 'BANK').reduce((s, a) => s + a.balance, 0);
    const totalUPI = accounts.filter(a => a.type === 'UPI').reduce((s, a) => s + a.balance, 0);

    return {
      accounts,
      totalLiquidity: totalCash + totalBank + totalUPI,
      breakdown: { cash: totalCash, bank: totalBank, upi: totalUPI }
    };
  }

  /**
   * Payment-In: one party's Tax Invoices that can still receive a payment,
   * with paid-so-far and outstanding computed by the SAME rule
   * createPayment's overpayment guard enforces (getInvoicePaidAmount:
   * direct PAID payments + this invoice's share of multi-invoice receipts),
   * so the form can never offer an amount the save would reject. Excludes
   * cancelled, draft and fully settled invoices. Read-only.
   */
  static async getOutstandingInvoicesForParty(params: { partyType: string; partyId: string; franchiseId?: string | null }) {
    const partyType = (params.partyType || 'CUSTOMER').toUpperCase();
    if (!['CUSTOMER', 'DEALER', 'FRANCHISE'].includes(partyType)) throw new PaymentValidationError('INVALID_PARTY', 'Party type must be CUSTOMER, DEALER or FRANCHISE.');
    if (!params.partyId) throw new PaymentValidationError('INVALID_PARTY', 'Select a party to load its outstanding invoices.');

    // An Order's party: customerId (or partyId) for CUSTOMER, partyId otherwise.
    const partyFilter = partyType === 'CUSTOMER'
      ? { OR: [{ customerId: params.partyId }, { partyType: 'CUSTOMER' as any, partyId: params.partyId }] }
      : { partyType: partyType as any, partyId: params.partyId };

    const invoices = await prisma.invoice.findMany({
      where: {
        status: { notIn: ['CANCELLED', 'DRAFT'] },
        order: { status: { not: 'CANCELLED' }, ...partyFilter, ...(params.franchiseId ? { franchiseId: params.franchiseId } : {}) },
      },
      include: {
        order: { select: {
          id: true, invoiceNum: true, partyType: true, partyId: true, customerId: true, franchiseId: true,
          payments: { where: { invoiceId: null, status: 'SUCCESS', isCancelled: false, allocations: { none: {} } }, select: { paidAmount: true } },
        } },
        payments: { select: { paidAmount: true, status: true, isCancelled: true } },
        allocations: { select: { amount: true, payment: { select: { status: true, isCancelled: true, invoiceId: true } } } },
      },
      orderBy: { createdAt: 'asc' },
    });

    const round2 = (n: number) => Math.round(n * 100) / 100;
    return invoices
      .map((inv) => {
        const direct = inv.payments.filter(p => p.status === 'PAID' && !p.isCancelled).reduce((s, p) => s + (p.paidAmount || 0), 0);
        const allocated = inv.allocations
          .filter(a => ['PAID', 'SUCCESS'].includes(a.payment.status) && !a.payment.isCancelled && a.payment.invoiceId !== inv.id)
          .reduce((s, a) => s + (a.amount || 0), 0);
        const returnCredits = (inv.order?.payments || []).reduce((s, p) => s + (p.paidAmount || 0), 0);
        const paidSoFar = round2(direct + returnCredits + allocated);
        return {
          id: inv.id,
          orderId: inv.orderId,
          invoiceNum: inv.order?.invoiceNum || null,
          createdAt: inv.createdAt,
          status: inv.status,
          finalAmount: inv.finalAmount,
          paidSoFar,
          outstanding: Math.max(0, round2(inv.finalAmount - paidSoFar)),
        };
      })
      .filter(i => i.outstanding > 0.009);
  }

  static async getInvoices(filters?: { franchiseId?: string; startDate?: string; endDate?: string; search?: string; status?: string } | string) {
    const opts = typeof filters === 'string' ? { franchiseId: filters } : (filters || {});
    const where: any = {};
    if (opts.franchiseId) {
      const targetFranchise = await prisma.franchise.findUnique({
        where: { id: opts.franchiseId },
        select: { id: true, isHQ: true }
      });
      if (targetFranchise && !targetFranchise.isHQ) {
        // A branch franchise's Sale Invoices are strictly sales to local CUSTOMER and DEALER parties
        where.order = {
          franchiseId: opts.franchiseId,
          partyType: { in: ['CUSTOMER', 'DEALER'] }
        };
      } else {
        where.order = { franchiseId: opts.franchiseId };
      }
    }
    if (opts.startDate || opts.endDate) {
      where.createdAt = {};
      if (opts.startDate) where.createdAt.gte = new Date(opts.startDate);
      if (opts.endDate) {
        const end = new Date(opts.endDate);
        end.setHours(23, 59, 59, 999);
        where.createdAt.lte = end;
      }
    }
    if (opts.status && opts.status !== 'ALL') {
      where.status = opts.status;
    }
    if (opts.search) {
      where.OR = [
        { order: { invoiceNum: { contains: opts.search, mode: 'insensitive' } } },
        { order: { customerName: { contains: opts.search, mode: 'insensitive' } } },
        { order: { customer: { name: { contains: opts.search, mode: 'insensitive' } } } },
      ];
    }

    const invoices = await prisma.invoice.findMany({
      where: Object.keys(where).length > 0 ? where : undefined,
      include: {
        order: {
          include: {
            customer: true,
            franchise: true,
            orderItems: {
              include: {
                product: true
              }
            }
          }
        },
        payments: true,
        allocations: { include: { payment: true } }
      },
      orderBy: { createdAt: 'desc' }
    });

    const dealerIds = [...new Set(invoices.map(i => i.order?.partyType === 'DEALER' ? i.order?.partyId : null).filter(Boolean))] as string[];
    if (dealerIds.length > 0) {
      const dealers = await prisma.dealer.findMany({
        where: { id: { in: dealerIds } }
      });
      const dealerMap = new Map(dealers.map(d => [d.id, d]));
      for (const inv of invoices) {
        if (inv.order?.partyType === 'DEALER' && inv.order?.partyId && dealerMap.has(inv.order.partyId)) {
          (inv.order as any).dealer = dealerMap.get(inv.order.partyId);
        }
      }
    }

    const buyerFranchiseIds = [...new Set(invoices.map(i => i.order?.partyType === 'FRANCHISE' ? i.order?.partyId : null).filter(Boolean))] as string[];
    if (buyerFranchiseIds.length > 0) {
      const buyerFranchises = await prisma.franchise.findMany({
        where: { id: { in: buyerFranchiseIds } }
      });
      const franchiseMap = new Map(buyerFranchises.map(f => [f.id, f]));
      for (const inv of invoices) {
        if (inv.order?.partyType === 'FRANCHISE' && inv.order?.partyId && franchiseMap.has(inv.order.partyId)) {
          (inv.order as any).buyerFranchise = franchiseMap.get(inv.order.partyId);
        }
      }
    }

    const challans = await prisma.deliveryChallan.findMany({ where: { sourceInvoiceId: { in: invoices.map(i => i.orderId) }, status: { in: ['IN_TRANSIT', 'OPEN', 'CLOSED', 'CONVERTED'] } }, select: { id: true, sourceInvoiceId: true } });
    const posted = new Set((await prisma.stockMovement.findMany({ where: { referenceType: 'INVOICE_FULFILMENT', referenceId: { in: challans.map(c => c.id) }, quantity: { lt: 0 } }, select: { referenceId: true } })).map(m => m.referenceId));
    const dispatched = new Set(challans.filter(c => posted.has(c.id)).map(c => c.sourceInvoiceId));
    return invoices.map(inv => ({ ...this.mergeAllocationsIntoPayments(inv), fulfilmentStatus: inv.order.inventory_deducted ? 'FULFILLED' : dispatched.has(inv.orderId) ? 'PARTIALLY_FULFILLED' : 'PENDING' }));
  }

  static async getInvoiceById(id: string) {
    const invoice = await prisma.invoice.findFirst({
      where: {
        OR: [
          { id },
          { orderId: id }
        ]
      },
      include: {
        order: {
          include: {
            customer: true,
            franchise: true,
            orderItems: {
              include: {
                product: true
              }
            }
          }
        },
        payments: true,
        allocations: { include: { payment: true } }
      }
    });
    if (!invoice) return null;

    if (invoice.order && invoice.order.partyType === 'DEALER' && invoice.order.partyId) {
      const dealer = await prisma.dealer.findUnique({
        where: { id: invoice.order.partyId }
      });
      if (dealer) {
        (invoice.order as any).dealer = dealer;
      }
    }

    if (invoice.order && invoice.order.partyType === 'FRANCHISE' && invoice.order.partyId) {
      const buyerFranchise = await prisma.franchise.findUnique({
        where: { id: invoice.order.partyId }
      });
      if (buyerFranchise) {
        (invoice.order as any).buyerFranchise = buyerFranchise;
      }
    }

    const fulfilment = await InvoiceFulfilmentService.state(prisma, invoice.orderId);
    return { ...this.mergeAllocationsIntoPayments(invoice), fulfilmentStatus: fulfilment.status };
  }

  // A multi-invoice receipt attributes its per-invoice share via
  // PaymentAllocation rather than Payment.invoiceId (see
  // FinanceService.createPayment), so `Invoice.payments` alone misses that
  // money. Every consumer of an Invoice's payment history (Payment-In's own
  // outstanding calc, the Tax Invoice detail view) reads `invoice.payments`
  // — normalizing here means none of them need to know PaymentAllocation
  // exists at all.
  private static mergeAllocationsIntoPayments(invoice: any): any {
    if (!invoice) return invoice;
    const allocationPayments = (invoice.allocations || [])
      .filter((a: any) => a.payment?.invoiceId !== invoice.id)
      .map((a: any) => ({
        id: a.payment?.id,
        paidAmount: a.amount,
        status: a.payment?.status,
        isCancelled: a.payment?.isCancelled,
        createdAt: a.payment?.createdAt,
        paymentMode: a.payment?.paymentMode,
        paymentNumber: a.payment?.paymentNumber,
        accountId: a.payment?.accountId,
        isAllocation: true,
      }));
    return { ...invoice, payments: [...(invoice.payments || []), ...allocationPayments] };
  }

  static async addExpense(data: any) {
    data = { ...data, amount: requirePositiveAmount(data.amount, 'Expense amount'), paymentMode: expensePaymentMode(data.paymentMode) };
    return prisma.$transaction(async (tx) => {
      // 1. Generate Expense Number
      const year = new Date().getFullYear();
      const count = await tx.expense.count({
        where: { date: { gte: new Date(year, 0, 1) } }
      });
      const expenseNumber = await nextFreeNumber(tx, 'expense-number', count + 1, n => `EXP-${year}-${String(n).padStart(4, '0')}`,
        value => tx.expense.findFirst({ where: { expenseNumber: value }, select: { id: true } }));

      const amount = data.amount;
      const initialPaidAmount = data.isPaidImmediately ? amount : 0;
      const status = data.isPaidImmediately ? "PAID" : "UNPAID";

      // 2. Create Expense
      const expense = await tx.expense.create({
        data: {
          expenseNumber,
          franchiseId: data.franchiseId,
          category: data.category,
          payee: data.payee,
          amount: amount,
          paidAmount: initialPaidAmount,
          description: data.note || data.description,
          date: data.date ? new Date(data.date) : new Date(),
          dueDate: data.dueDate ? new Date(data.dueDate) : null,
          status: status,
          accountId: data.accountId,
          paymentMode: data.paymentMode || 'CASH'
        }
      });

      // 3. If PAID immediately and account provided, hit the ledger
      if (initialPaidAmount > 0 && data.accountId) {
        await this.createPayment({
          tx,
          amount: initialPaidAmount,
          flow: 'OUT',
          status: 'PAID',
          sourceAccount: data.accountId,
          franchiseId: await AccountService.branchOnly(data.franchiseId, tx),
          chequeNumber: data.chequeNumber,
          chequeDate: data.chequeDate,
          bankName: data.bankName,
          method: expense.paymentMode || 'CASH',
          sourceModule: 'EXPENSE',
          linkedDocType: 'EXPENSE_BILL',
          linkedDocId: expense.id,
          entity: expense.payee || expense.category,
          createdBy: data.createdBy || 'SYSTEM'
        });
      }

      return expense;
    });
  }

  static async recordExpensePayment(expenseId: string, data: { amount: number, accountId: string, paymentMode: any, note?: string, createdBy?: string, actor?: ActingUser, chequeNumber?: string, chequeDate?: string, bankName?: string }) {
    data.amount = requirePositiveAmount(data.amount, 'Payment amount');
    data.paymentMode = expensePaymentMode(data.paymentMode);
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Expense" WHERE id = ${expenseId} FOR UPDATE`;
      const expense = await tx.expense.findUnique({ where: { id: expenseId } });
      if (!expense) throw new AppError("Expense not found", 404);
      if (data.actor) {
        await assertCanActOnFranchise(data.actor, expense.franchiseId, 'expense', tx);
        if (data.accountId) {
          const acc = await tx.account.findUnique({ where: { id: data.accountId }, select: { franchiseId: true } });
          if (!acc) throw new AppError('Payment account not found', 404);
          await assertCanActOnFranchise(data.actor, acc.franchiseId, 'payment account', tx);
        }
      }
      if (expense.isCancelled) throw new Error("Cannot pay a cancelled expense");

      const remaining = expense.amount - expense.paidAmount;
      if (data.amount > remaining + 0.01) { // small buffer for float
        throw new Error(`Payment amount ₹${data.amount} exceeds remaining balance ₹${remaining}`);
      }

      const newPaidAmount = expense.paidAmount + data.amount;
      const newStatus = newPaidAmount >= expense.amount - 0.01 ? "PAID" : "PARTIAL";

      // 1. Update Expense
      await tx.expense.update({
        where: { id: expenseId },
        data: {
          paidAmount: newPaidAmount,
          status: newStatus,
          accountId: data.accountId, // Store last used account
          paymentMode: data.paymentMode
        }
      });

      // 2. Create Payment Record
      await this.createPayment({
        tx,
        amount: data.amount,
        flow: 'OUT',
        status: 'PAID',
        sourceAccount: data.accountId,
        franchiseId: await AccountService.branchOnly(expense.franchiseId, tx),
        chequeNumber: data.chequeNumber,
        chequeDate: data.chequeDate,
        bankName: data.bankName,
        method: data.paymentMode,
        sourceModule: 'EXPENSE',
        linkedDocType: 'EXPENSE_BILL',
        linkedDocId: expense.id,
        entity: expense.payee || expense.category,
        transactionRef: data.note,
        createdBy: data.createdBy || 'SYSTEM'
      });

      return { success: true };
    });
  }

  static async cancelExpense(expenseId: string, cancelledBy?: string, actor?: ActingUser) {
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Expense" WHERE id = ${expenseId} FOR UPDATE`;
      const expense = await tx.expense.findUnique({ where: { id: expenseId } });
      if (!expense) throw new AppError("Expense not found", 404);
      // Audit H-13: franchise admins may cancel only their own franchise's expenses.
      if (actor) await assertCanActOnFranchise(actor, expense.franchiseId, 'expense', tx);
      if (expense.isCancelled) return { success: true, alreadyCancelled: true };
      // Any money already paid against the bill must be reversed first (via
      // payment cancellation) — otherwise cash stays spent against a bill
      // that no longer exists. Previously only a FULLY paid bill was blocked.
      if (expense.paidAmount > 0.009) {
        throw new AppError("Cannot cancel an expense that has payments recorded against it. Cancel those payments first.", 400);
      }
      await writeAuditLog(tx, {
        module: 'FINANCE',
        action: 'EXPENSE_CANCELLED',
        recordId: expense.id,
        oldValue: { status: expense.status, amount: expense.amount },
        actor: actor ? { ...actor, label: cancelledBy } : { label: cancelledBy }
      });

      // 1. Mark as cancelled
      await tx.expense.update({
        where: { id: expenseId },
        data: {
          isCancelled: true,
          cancelledAt: new Date(),
          status: "CANCELLED"
        }
      });

      // 2. If there were partial payments, they should probably be reversed?
      // For now, enterprise logic usually requires manual reversal of payments to maintain audit trail.
      // But we can check if there are any payments linked and warn.

      return { success: true };
    });
  }

  /**
   * Voids the CustomerLedger effect of a cancelled document without deleting
   * history: for every customer with rows of the given reference types keyed
   * to `referenceId`, posts one ADJUSTMENT row for the opposite of their net
   * amount. Earlier ADJUSTMENT rows on the same referenceId are part of that
   * net, so calling this again (retry, backfill) posts nothing — no duplicate
   * reversals. Returns the rows it created.
   */
  static async reverseCustomerLedgerEntries(tx: any, params: {
    referenceId: string;
    referenceTypes: Array<'SALE' | 'PAYMENT' | 'RETURN'>;
    note: string;
  }) {
    const rows = await tx.customerLedger.findMany({
      where: { referenceId: params.referenceId, referenceType: { in: [...params.referenceTypes, 'ADJUSTMENT'] } },
      orderBy: { createdAt: 'asc' }
    });
    const netByCustomer = new Map<string, { net: number; paymentMode: any }>();
    for (const r of rows) {
      const entry = netByCustomer.get(r.customerId) || { net: 0, paymentMode: r.paymentMode };
      entry.net += r.type === 'DEBIT' ? r.amount : -r.amount;
      netByCustomer.set(r.customerId, entry);
    }
    const created: any[] = [];
    for (const [customerId, { net, paymentMode }] of netByCustomer) {
      const amount = Math.round(Math.abs(net) * 100) / 100;
      if (amount < 0.01) continue;
      created.push(await tx.customerLedger.create({
        data: {
          customerId,
          type: net > 0 ? 'CREDIT' : 'DEBIT',
          amount,
          paymentMode: paymentMode || 'CASH',
          referenceType: 'ADJUSTMENT',
          referenceId: params.referenceId,
          note: params.note
        }
      }));
    }
    return created;
  }

  static async cancelInvoice(invoiceId: string, user?: any) {
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ${invoiceId} FOR UPDATE`;
      const invoice = await tx.invoice.findUnique({ where: { id: invoiceId }, include: { order: { select: { franchiseId: true, invoiceNum: true } } } });
      if (!invoice) throw new AppError("Invoice not found", 404);
      // Audit H-13: franchise admins may cancel only their own franchise's invoices.
      if (user) await assertCanActOnFranchise(user, invoice.order?.franchiseId, 'invoice', tx);
      if (invoice.status === "CANCELLED") throw new Error("Invoice is already cancelled");
      await writeAuditLog(tx, {
        module: 'FINANCE',
        action: 'INVOICE_CANCELLED',
        recordId: invoice.id,
        oldValue: { status: invoice.status, invoiceNum: invoice.order?.invoiceNum, finalAmount: invoice.finalAmount },
        actor: user ? { userId: user.userId, role: user.role, franchiseId: user.franchiseId ?? null } : null
      });

      const dispatches = await tx.deliveryChallan.findMany({ where: { sourceInvoiceId: invoice.orderId, status: { in: ['IN_TRANSIT', 'OPEN', 'CLOSED', 'CONVERTED'] } }, select: { id: true } });
      if (dispatches.length && await tx.stockMovement.count({ where: { referenceType: 'INVOICE_FULFILMENT', referenceId: { in: dispatches.map(d => d.id) } } })) throw new Error('Cancel or reverse linked dispatches before cancelling this invoice.');
      const activePayments = await tx.payment.findMany({
        where: { invoiceId, status: "PAID", isCancelled: false }
      });
      // Also block if this invoice received money as part of a multi-invoice
      // receipt (PaymentAllocation) — that money is real and allocated here
      // even though the parent Payment.invoiceId points at no single invoice.
      const activeAllocations = await tx.paymentAllocation.findMany({
        where: { invoiceId, payment: { status: { in: ["PAID", "SUCCESS"] }, isCancelled: false } }
      });
      if (activePayments.length > 0 || activeAllocations.length > 0) {
        throw new Error("Cannot cancel an invoice with active payments. Please cancel payments first.");
      }
      // Goods already taken back through Sales Returns have had their stock
      // restored by the return; cancelling the invoice on top would restore
      // it a second time (audit H-07).
      const returns = await tx.returnOrder.count({ where: { posOrderId: invoice.orderId, status: { not: 'REJECTED' } } });
      if (returns > 0) {
        throw new AppError('This invoice has sales returns recorded against it and cannot be cancelled. Settle it through Sales Returns instead.', 409);
      }

      await tx.invoice.update({
        where: { id: invoiceId },
        data: { status: "CANCELLED" }
      });

      if (invoice.orderId) {
        // Release the unique link to a source Sales Order (Order.sourceSalesOrderId
        // is @unique) so the order can be invoiced again (audit H-07).
        const order = await tx.order.update({
          where: { id: invoice.orderId },
          data: { status: "CANCELLED", paymentStatus: "CANCELLED", sourceSalesOrderId: null }
        });

        // Audit H-07: put the invoiced goods back into stock, onto the exact
        // lots (and at the exact cost) the sale consumed.
        await this.restoreInvoiceStock(tx, order.id, order.invoiceNum, user?.userId || 'system');
        await this.reopenSourceDocuments(tx, order.id);

        // Reverse the receivable this invoice put on the customer ledger
        // (its SALE debit, plus any payment credit keyed to the order
        // itself). The original rows stay for audit; the reversal nets the
        // invoice to zero. Its payments were already cancelled above (a
        // precondition), and cancelPayment reverses their own ledger rows.
        await this.reverseCustomerLedgerEntries(tx, {
          referenceId: order.id,
          referenceTypes: ['SALE', 'PAYMENT'],
          note: `Reversal — Invoice #${order.invoiceNum} cancelled`
        });
      }

      return { success: true, message: "Invoice cancelled successfully" };
    });
  }

  /**
   * Reverses every SALES_OUT movement an invoice posted (referenceType ORDER),
   * crediting each consumed lot back at its own historical cost. Idempotent:
   * a second call finds the INVOICE_CANCEL restock already present and does
   * nothing.
   */
  static async restoreInvoiceStock(tx: any, orderId: string, invoiceNum: string, userId: string, note = `Stock restored — Invoice ${invoiceNum} cancelled`) {
    const already = await tx.stockMovement.count({ where: { referenceType: 'INVOICE_CANCEL', referenceId: orderId } });
    if (already > 0) return;

    const sales = await tx.stockMovement.findMany({
      where: { referenceType: 'ORDER', referenceId: orderId, movementType: 'SALES_OUT' },
      orderBy: { createdAt: 'asc' }
    });
    for (const m of sales) {
      const qty = Math.abs(m.baseQty ?? m.quantity);
      if (!(qty > 0)) continue;
      const allocation: Array<{ batchId: string | null; qty: number; unitCost: number }> = [];
      const breakdown = Array.isArray(m.consumptionBreakdown) ? (m.consumptionBreakdown as any[]) : null;
      if (breakdown && breakdown.length) {
        for (const c of breakdown) allocation.push({ batchId: c.batchId || null, qty: Number(c.qty) || 0, unitCost: Number(c.unitCost) || 0 });
      } else if (m.batchId) {
        allocation.push({ batchId: m.batchId, qty, unitCost: m.unitCost || 0 });
      }
      const covered = allocation.reduce((s, a) => s + a.qty, 0);
      if (qty - covered > 0.0001) allocation.push({ batchId: null, qty: qty - covered, unitCost: m.unitCost || 0 });

      await InventoryService.restoreToBatches(tx, {
        itemId: m.itemId,
        allocation,
        movementType: 'SALES_RETURN_IN',
        referenceType: 'INVOICE_CANCEL',
        referenceId: orderId,
        note,
        userId,
        warehouseId: m.warehouseId,
      });
    }
    if (sales.length) await tx.order.update({ where: { id: orderId }, data: { inventory_deducted: false } });
  }

  /**
   * After an invoice is cancelled, the document it was converted from must be
   * convertible again — otherwise the sale can never be re-invoiced (the
   * converted* links are unique / terminal statuses).
   */
  private static async reopenSourceDocuments(tx: any, orderId: string) {
    await tx.salesOrder.updateMany({ where: { convertedInvoiceId: orderId }, data: { status: 'CONFIRMED', convertedInvoiceId: null } });
    await tx.proformaInvoice.updateMany({ where: { convertedInvoiceId: orderId }, data: { status: 'SENT', convertedInvoiceId: null } });
    await tx.quotation.updateMany({ where: { convertedInvoiceId: orderId }, data: { status: 'ACCEPTED', convertedInvoiceId: null } });
    await tx.deliveryChallan.updateMany({ where: { convertedOrderId: orderId, status: 'CONVERTED' }, data: { status: 'CLOSED', convertedOrderId: null, convertedInvoiceId: null } });
  }

  static async getExpenseDetails(expenseId: string) {
    const expense = await prisma.expense.findUnique({
      where: { id: expenseId },
      include: { account: true }
    });

    if (!expense) throw new Error("Expense not found");

    const payments = await prisma.payment.findMany({
      where: {
        linkedDocId: expenseId,
        linkedDocType: 'EXPENSE_BILL',
        isCancelled: false
      },
      orderBy: { createdAt: 'desc' }
    });

    return {
      ...expense,
      payments
    };
  }

  static async getExpenses(franchiseId?: string, startDate?: string, endDate?: string) {
    const where: any = {
      ...(franchiseId ? { franchiseId } : {}),
      isCancelled: false
    };
    if (startDate || endDate) {
      where.date = {
        ...(startDate ? { gte: new Date(startDate) } : {}),
        ...(endDate ? { lte: new Date(endDate) } : {})
      };
    }
    return prisma.expense.findMany({
      where,
      include: { account: true },
      orderBy: { date: 'desc' }
    });
  }

  // entityId is a foreign id into one of several master tables depending on
  // entityType (CUSTOMER/DEALER/FRANCHISE/VENDOR) — Payment has no FK/relation
  // for it (it's deliberately generic across modules), so resolving a display
  // name means a manual per-type lookup instead of an `include`.
  private static async resolvePartyName(entityType: string | null, entityId: string | null): Promise<string | null> {
    if (!entityId) return null;
    switch (entityType) {
      case 'CUSTOMER': return (await prisma.customer.findUnique({ where: { id: entityId } }))?.name || null;
      case 'DEALER': return (await prisma.dealer.findUnique({ where: { id: entityId } }))?.name || null;
      case 'FRANCHISE': return (await prisma.franchise.findUnique({ where: { id: entityId } }))?.name || null;
      case 'VENDOR': return (await prisma.vendor.findUnique({ where: { id: entityId } }))?.name || null;
      default: return null;
    }
  }

  // `opts` are optional and only applied when a caller passes them, so
  // existing callers (Accounting → Payments, Payout Receipts) are unchanged.
  //  - startDate / endDate: "YYYY-MM-DD", inclusive, as IST calendar days.
  //    Previously the Payment-In page sent these but they were ignored, so
  //    its date filter never changed the list.
  //  - type: INFLOW | OUTFLOW, using the same flow rule as the mapped `flow`
  //    field below (VENDOR = OUT, everything else = IN).
  static async getPayments(franchiseId?: string, opts: { startDate?: string; endDate?: string; type?: string } = {}) {
    const IST = '+05:30';
    const createdAt: any = {};
    if (opts.startDate && /^\d{4}-\d{2}-\d{2}$/.test(opts.startDate)) createdAt.gte = new Date(`${opts.startDate}T00:00:00.000${IST}`);
    if (opts.endDate && /^\d{4}-\d{2}-\d{2}$/.test(opts.endDate)) createdAt.lte = new Date(`${opts.endDate}T23:59:59.999${IST}`);
    const flowWhere = opts.type === 'INFLOW'
      ? { OR: [{ entityType: null }, { entityType: { not: 'VENDOR' } }] }
      : opts.type === 'OUTFLOW' ? { entityType: 'VENDOR' } : null;
    // What a branch paid its own vendors belongs to no sales order.
    const vendorIds = franchiseId && opts.type !== 'INFLOW'
      ? (await prisma.vendor.findMany({ where: (await gstBooks(franchiseId)).vendors, select: { id: true } })).map(v => v.id)
      : [];

    const payments = await prisma.payment.findMany({
      where: {
        ...(Object.keys(createdAt).length ? { createdAt } : {}),
        ...(flowWhere ? { AND: [flowWhere] } : {}),
        // A multi-invoice receipt has orderId=null (it doesn't belong to
        // one order), so the plain `order: { franchiseId }` filter below
        // would silently exclude it from every franchise-scoped query —
        // match via its allocated invoices' orders too.
        ...(franchiseId ? {
          OR: [
            { order: { franchiseId } },
            { allocations: { some: { invoice: { order: { franchiseId } } } } },
            { entityType: 'VENDOR', entityId: { in: vendorIds } },
          ],
        } : {}),
      },
      // allocations → invoice numbers for a multi-invoice receipt (orderId is null there).
      include: { order: true, invoice: true, account: true, allocations: { include: { invoice: { include: { order: { select: { invoiceNum: true } } } } } } },
      orderBy: { createdAt: 'desc' }
    });

    // Expense traceability — same additive-lookup pattern as
    // AccountService.getAccountById's `expenseById` join: linkedDocId has
    // no Prisma relation, so batch-resolve payee/category for every
    // EXPENSE-sourced payment here instead of leaving a fully-known source
    // (an Expense payment) to fall through to "Manual Entry".
    const expenseIds = Array.from(new Set(
      payments.filter(p => p.sourceModule === 'EXPENSE' && p.linkedDocId).map(p => p.linkedDocId as string)
    ));
    const linkedExpenses = expenseIds.length
      ? await prisma.expense.findMany({ where: { id: { in: expenseIds } }, select: { id: true, payee: true, category: true } })
      : [];
    const expenseById = new Map(linkedExpenses.map(e => [e.id, e]));

    return Promise.all(payments.map(async p => {
      const partyName = await this.resolvePartyName(p.entityType, p.entityId);

      // Fallback description for a payment whose party isn't resolvable via
      // resolvePartyName (Expense stores payee/category text in entityId,
      // not a Vendor id — see addExpense/recordExpensePayment — so the
      // VENDOR lookup above always misses for it) and has no transactionRef
      // either. Only used when both of those are already absent, so no
      // currently-correct entity string changes.
      let sourceLabel: string | null = null;
      if (p.sourceModule === 'EXPENSE') {
        const linkedExpense = p.linkedDocId ? expenseById.get(p.linkedDocId) : undefined;
        const payee = linkedExpense?.payee || p.entityId || null;
        const category = linkedExpense?.category || null;
        sourceLabel = payee ? `Expense - ${payee}` : category ? `Expense Payment - ${category}` : null;
      } else if (p.sourceModule === 'POS' && p.order?.customerName) {
        sourceLabel = `POS Payment - ${p.order.customerName}`;
      }

      return {
        id: p.id,
        paymentNumber: p.paymentNumber,
        // Both naming conventions are kept: `date`/`entity`/`method`/`amount`
        // for existing consumers (accounting/payments, franchise/payments),
        // `createdAt`/`paidAmount`/`paymentMode`/`entityId`/`entityType` for
        // consumers that read the raw Payment field names directly (sales
        // Payment-In list).
        date: p.createdAt.toISOString(),
        createdAt: p.createdAt.toISOString(),
        entity: partyName || p.transactionRef || sourceLabel || "Manual Entry",
        partyName: partyName,
        entityId: p.entityId,
        entityType: p.entityType,
        flow: p.entityType === 'VENDOR' ? 'OUT' : 'IN',
        method: p.paymentMode,
        paymentMode: p.paymentMode,
        amount: p.paidAmount,
        paidAmount: p.paidAmount,
        status: p.status,
        reference: p.transactionRef || "",
        type: p.type,
        sourceModule: p.sourceModule,
        linkedDocType: p.linkedDocType,
        linkedDocId: p.linkedDocId,
        invoiceId: p.invoiceId,
        orderId: p.order?.id || p.invoice?.orderId || null,
        invoiceNum: p.order?.invoiceNum || null,
        // Every invoice this receipt settles (single or multi-invoice).
        invoiceNums: Array.from(new Set([p.order?.invoiceNum, ...(p.allocations || []).map((a: any) => a.invoice?.order?.invoiceNum)].filter(Boolean))),
        isCancelled: p.isCancelled,
        accountName: p.account?.name || "Unknown",
      };
    }));
  }

  // Party-wise GST, from the same documents GSTR-1 and GSTR-2 use, so the
  // totals agree with GSTR-3B.
  static async getGstReportData(franchiseIdOrFilters?: any, startDateParam?: string, endDateParam?: string) {
    const { franchiseId, startDate, endDate } = normalizeReportFilters(franchiseIdOrFilters, startDateParam, endDateParam);
    const [outward, inward] = await Promise.all([
      this.getGSTR1Data({ franchiseId, startDate, endDate }),
      this.getGSTR2Data({ franchiseId, startDate, endDate })
    ]);
    const partyMap: Record<string, { partyName: string; saleTax: number; purchaseTax: number }> = {};
    const row = (name: string) => (partyMap[name] ??= { partyName: name, saleTax: 0, purchaseTax: 0 });
    for (const r of [...outward.sale, ...outward.creditNotes]) row(r.partyName).saleTax += r.totalTax;
    for (const r of [...inward.data, ...inward.debitNotes]) row(r.vendorName).purchaseTax += r.totalTax;

    const data = Object.values(partyMap).map(r => ({ ...r, saleTax: Number(r.saleTax.toFixed(2)), purchaseTax: Number(r.purchaseTax.toFixed(2)) }));
    const total = (key: 'saleTax' | 'purchaseTax') => Number(data.reduce((acc, r) => acc + r[key], 0).toFixed(2));
    return { data, totalTaxIn: total('saleTax'), totalTaxOut: total('purchaseTax') };
  }

  static async getGstRateReportData(franchiseIdOrFilters?: any, startDateParam?: string, endDateParam?: string) {
    const { franchiseId, startDate, endDate } = normalizeReportFilters(franchiseIdOrFilters, startDateParam, endDateParam);
    const books = await gstBooks(franchiseId);
    const dateFilter = buildCreatedAtFilter(startDate, endDate);
    const billDateFilter = buildBillDateFilter(startDate, endDate);

    // Sales: use the same canonical source as GSTR-1 — finalSaleWhere covers
    // both TAX_INVOICE (any non-CANCELLED status) and POS (COMPLETED/REFUNDED).
    const orders = await prisma.order.findMany({
      where: finalSaleWhere({
        ...saleBooks(books),
        ...dateFilter
      }),
      select: { subTotal: true, taxAmount: true }
    });

    // Purchases: use VendorInvoice (Purchase Bill) — the canonical source for
    // GSTR-2. A PO/GRN alone never has real GST tax amounts until a bill is
    // raised against it; querying procurementOrder.poItems yields zeros.
    const invoices = await prisma.vendorInvoice.findMany({
      where: {
        procurementOrder: {
          ...books.orders,
          status: { not: 'CANCELLED' as any }
        },
        ...billDateFilter
      },
      select: { subtotal: true, cgst: true, sgst: true, igst: true }
    });
    for (const r of await inwardFromHq(books, finalSaleWhere(dateFilter))) invoices.push({ subtotal: r.taxableValue, cgst: r.cgst, sgst: r.sgst, igst: r.igst });

    const knownBrackets = [5, 12, 18, 28];
    type RateRow = {
      taxName: string;
      taxPercent: number;
      taxableSaleAmount: number;
      taxIn: number;
      taxablePurchaseAmount: number;
      taxOut: number;
    };
    const rateMap: Record<number, RateRow> = {};
    knownBrackets.forEach(b => {
      rateMap[b] = { taxName: `GST ${b}%`, taxPercent: b, taxableSaleAmount: 0, taxIn: 0, taxablePurchaseAmount: 0, taxOut: 0 };
    });

    const nearestBracket = (rate: number) =>
      knownBrackets.reduce((prev, curr) => (Math.abs(curr - rate) < Math.abs(prev - rate) ? curr : prev), 5);

    // Aggregate sales: derive effective rate from order-level subTotal / taxAmount
    // (the same fields GSTR-1 uses), bucket to nearest standard GST bracket.
    orders.forEach(o => {
      const taxableValue = o.subTotal || 0;
      const taxAmount = o.taxAmount || 0;
      if (taxableValue <= 0) return;
      const effectiveRate = Number(((taxAmount / taxableValue) * 100).toFixed(2));
      const bracket = nearestBracket(effectiveRate);
      if (rateMap[bracket]) {
        rateMap[bracket].taxableSaleAmount += taxableValue;
        rateMap[bracket].taxIn += taxAmount;
      }
    });

    // Aggregate purchases: derive effective rate from VendorInvoice totals
    // (the same fields GSTR-2 uses).
    invoices.forEach(inv => {
      const taxableValue = inv.subtotal || 0;
      const totalTax = (inv.cgst || 0) + (inv.sgst || 0) + (inv.igst || 0);
      if (taxableValue <= 0) return;
      const effectiveRate = Number(((totalTax / taxableValue) * 100).toFixed(2));
      const bracket = nearestBracket(effectiveRate);
      if (rateMap[bracket]) {
        rateMap[bracket].taxablePurchaseAmount += taxableValue;
        rateMap[bracket].taxOut += totalTax;
      }
    });

    // Only return rows that have actual data; suppress empty bracket placeholders.
    const data = Object.values(rateMap)
      .filter(r => r.taxableSaleAmount > 0 || r.taxablePurchaseAmount > 0 || r.taxIn > 0 || r.taxOut > 0)
      .map(r => ({
        ...r,
        taxableSaleAmount: Number(r.taxableSaleAmount.toFixed(2)),
        taxIn: Number(r.taxIn.toFixed(2)),
        taxablePurchaseAmount: Number(r.taxablePurchaseAmount.toFixed(2)),
        taxOut: Number(r.taxOut.toFixed(2))
      }));

    return {
      data,
      totalTaxIn: Number(data.reduce((acc, r) => acc + r.taxIn, 0).toFixed(2)),
      totalTaxOut: Number(data.reduce((acc, r) => acc + r.taxOut, 0).toFixed(2))
    };
  }

  // TCS is never charged or stored on a bill, so there is nothing to report:
  // this used to show a made-up 1% on every sale (see the TDS notes below).
  static async getTcsReceivableData(franchiseIdOrFilters?: any, startDateParam?: string, endDateParam?: string) {
    void franchiseIdOrFilters;
    void startDateParam;
    void endDateParam;
    return { data: [] as any[], totalPurchaseWithTcs: 0, totalTcs: 0 };
  }

  // NOTE: There is no persisted TDS applicability/section/rate model anywhere in the
  // schema (no TdsConfig, no vendor PAN/threshold tracking, no deduction recorded at
  // payment time). This previously fabricated a "TDS" row for every single
  // ProcurementOrder at a flat, unconditional 1% of subtotal under a hardcoded
  // section 194Q — regardless of whether TDS actually applied to that vendor/order.
  // That produced misleading reports (e.g. TDS Amount > 0 with no real TDS base,
  // every row stamped "194Q"). Until genuine TDS applicability/rate/section data is
  // captured on real transactions, this must return no rows rather than invented ones.
  static async getTdsPayableData(franchiseIdOrFilters?: any, startDateParam?: string, endDateParam?: string) {
    void franchiseIdOrFilters;
    void startDateParam;
    void endDateParam;
    return { data: [] as any[], totalPurchaseWithTds: 0, totalTds: 0 };
  }

  // NOTE: Same issue as getTdsPayableData above — this previously fabricated a "TDS"
  // row for every single completed Order at a flat, unconditional 1% of subTotal
  // under a hardcoded section 194Q, with no real TDS applicability/rate data behind
  // it. Returns no rows until genuine TDS tracking exists.
  static async getTdsReceivableData(franchiseIdOrFilters?: any, startDateParam?: string, endDateParam?: string) {
    void franchiseIdOrFilters;
    void startDateParam;
    void endDateParam;
    return { data: [] as any[], totalSaleWithTds: 0, totalTds: 0 };
  }

  // TCS is never charged or stored on a bill, so there is nothing to report:
  // this used to show a made-up 1% on every sale (see the TDS notes below).
  static async getForm27eqData(franchiseIdOrFilters?: any, startDateParam?: string, endDateParam?: string) {
    void franchiseIdOrFilters;
    void startDateParam;
    void endDateParam;
    return { data: [] as any[], totalSaleWithTcs: 0, totalTcs: 0 };
  }


  /**
   * Central Ledger Entry Creation
   */
  // Total actually paid toward one Invoice, from BOTH sources of truth:
  // a direct single-invoice Payment (Payment.invoiceId) and any
  // PaymentAllocation rows from a multi-invoice receipt that included this
  // invoice. Used everywhere "how much has this invoice collected" is
  // decided (overpayment guard, status recompute, cancel-invoice guard) so
  // an invoice's history is correct regardless of which path it was paid
  // through.
  static async getInvoicePaidAmount(tx: any, invoiceId: string): Promise<number> {
    const [direct, credits, allocated] = await Promise.all([
      tx.payment.aggregate({
        where: { invoiceId, status: 'PAID', isCancelled: false },
        _sum: { paidAmount: true },
      }),
      // Return credits settled against this bill: no money moved, so they
      // are SUCCESS payments on the order rather than PAID on the invoice.
      tx.payment.aggregate({
        where: { invoiceId: null, order: { invoice: { id: invoiceId } }, status: 'SUCCESS', isCancelled: false, allocations: { none: {} } },
        _sum: { paidAmount: true },
      }),
      tx.paymentAllocation.aggregate({
        where: {
          invoiceId,
          payment: {
            // SUCCESS: a branch's own payment to HQ on its franchise order.
            status: { in: ['PAID', 'SUCCESS'] },
            isCancelled: false,
            OR: [
              { invoiceId: null },
              { invoiceId: { not: invoiceId } }
            ]
          }
        },
        _sum: { amount: true },
      }),
    ]);
    return (direct._sum.paidAmount || 0) + (credits._sum.paidAmount || 0) + (allocated._sum.amount || 0);
  }

  // Report-query counterpart to getInvoicePaidAmount, for the many read
  // paths that already fetch an Order with `payments` included and sum
  // `paidAmount` in memory (Sales Report, Receivables, All Transactions,
  // customer/dealer balances, ...). Those sums silently missed a
  // multi-invoice receipt's share, since that Payment's orderId is null —
  // its money is only visible via `order.invoice.allocations`. Callers pass
  // their own already-loaded `order.payments` plus (optionally)
  // `order.invoice.allocations` — see callers for the required `include`
  // shape — and the SAME validity predicate they already apply to
  // `payments`, so this only adds the missing term and changes no other
  // behavior at any call site.
  private static sumOrderPaidWithAllocations(
    payments: { id?: string; paidAmount: number; isCancelled: boolean; status: string }[] | null | undefined,
    allocations: { amount: number; payment: { id?: string; invoiceId?: string | null; status: string; isCancelled: boolean } }[] | null | undefined,
    isValid: (p: { status: string; isCancelled: boolean }) => boolean
  ): number {
    const directIds = new Set((payments || []).map((p: any) => p.id).filter(Boolean));
    const direct = (payments || [])
      .filter((p) => isValid(p))
      .reduce((s, p) => s + (p.paidAmount || 0), 0);
    const allocated = (allocations || [])
      .filter((a) => {
        if (!isValid(a.payment)) return false;
        // If payment id is available, ensure we don't double count a payment already in the direct list
        if ((a.payment as any).id && directIds.has((a.payment as any).id)) return false;
        // If the payment was created with an explicit invoiceId (legacy single invoice path),
        // its paidAmount is already fully counted in the direct `payments` list.
        if ((a.payment as any).invoiceId) return false;
        return true;
      })
      .reduce((s, a) => s + (a.amount || 0), 0);
    return direct + allocated;
  }

  static async createPayment(data: any) {
    const amount = parseFloat(data.amount);
    // Server-side backstop for the ₹0/negative payment guard — the frontend
    // already checks this, but this is the only place that must actually
    // enforce it, since a client-supplied amount can never be trusted.
    if (!(amount > 0)) {
      throw new Error('Invalid payment amount: must be greater than zero.');
    }
    const flow = data.flow as 'IN' | 'OUT';
    const status = (data.status || 'PAID') as string;
    const sourceId = data.sourceAccount as string;
    const sourceModule = (data.sourceModule || 'MANUAL');
    const linkedDocType = data.linkedDocType || 'DIRECT';
    const linkedDocId = data.linkedDocId;
    const entityId = data.entityId || data.entity; // Compatibility with both naming conventions
    // A vendor's bill is settled only by that vendor's own payment.
    const vendorId: string | null = data.entityType === 'VENDOR' && entityId ? entityId : null;
    if (data.vendorInvoiceId && !vendorId) throw new PaymentValidationError('BILL_VENDOR_MISMATCH', 'A vendor bill can only be paid to its own vendor.');

    // Robust type mapping for cross-module compatibility
    let paymentType = data.type || 'DIRECT';
    console.log(`[FinanceService] Incoming payment type: ${data.type}, Resolved to: ${paymentType}`);
    if (paymentType === 'PAYMENT') {
      paymentType = 'INVOICE_LINKED';
      console.log(`[FinanceService] Remapped PAYMENT to INVOICE_LINKED`);
    }

    if (flow !== 'IN' && flow !== 'OUT') {
      throw new Error('Invalid payment direction. Must be IN or OUT.');
    }

    const accountTypeMap: Record<string, string> = {
      CASH_ACCOUNT: 'CASH',
      BANK_ACCOUNT: 'BANK',
      UPI_WALLET: 'UPI',
      CASH: 'CASH',
      BANK: 'BANK',
      UPI: 'UPI',
      CARD: 'BANK', // Map CARD to BANK type
      WALLET: 'UPI'  // Map WALLET to UPI type
    };
    const accountType = accountTypeMap[sourceId] ?? accountTypeMap[data.method] ?? 'CASH';

    const paymentModeMap: Record<string, string> = {
      CASH: 'CASH',
      UPI: 'UPI',
      CARD: 'CARD',
      BANK: 'BANK_TRANSFER',
      BANK_TRANSFER: 'BANK_TRANSFER',
      CHEQUE: 'CHEQUE',
      NEFT: 'NEFT',
      ONLINE: 'ONLINE',
      CREDIT: 'CASH', // Default CREDIT to CASH
      ADVANCE: 'CASH' // Default ADVANCE to CASH
    };
    let resolvedPaymentMode = paymentModeMap[data.method] || paymentModeMap[sourceId] || 'CASH';

    // Multi-invoice receipt support: `data.allocations` is an optional
    // [{invoiceId, amount}] list. A single-entry list behaves EXACTLY like
    // the legacy `data.invoiceId` field (normalized into `singleInvoiceId`
    // below, so every pre-existing single-invoice code path — Payment.
    // invoiceId/orderId, the overpayment guard, the status recompute — is
    // untouched and unaware anything changed). Only 2+ entries take the new
    // PaymentAllocation path, where Payment.invoiceId/orderId are left null
    // because the receipt doesn't belong to one invoice/order.
    const rawAllocations: { invoiceId: string; amount: number }[] | undefined =
      Array.isArray(data.allocations) && data.allocations.length > 0 ? data.allocations : undefined;
    const isMultiInvoice = !!rawAllocations && rawAllocations.length >= 2;
    const singleInvoiceId: string | undefined =
      data.invoiceId || (rawAllocations && rawAllocations.length === 1 ? rawAllocations[0].invoiceId : undefined);

    // Audit: payment dates are validated (no future dates, bounded backdating).
    const paymentDate = resolvePaymentDate(data.createdAt);

    const operation = async (tx: any) => {
      // Payments to one vendor run one after the other (see vendor-settlement).
      if (vendorId && !(await lockVendor(tx, vendorId))) throw new PaymentValidationError('VENDOR_NOT_FOUND', 'Vendor not found.');
      // 0. Idempotency: a retry/double-click/API re-entry carrying the same
      // key must return the ALREADY-created payment instead of posting a
      // second one. Checked first so a fast in-transaction re-entry never
      // reaches the ledger-write step below; the `idempotencyKey` column's
      // unique constraint is the hard backstop for a true concurrent race
      // (two requests both passing this check before either commits).
      if (data.idempotencyKey) {
        const existing = await tx.payment.findUnique({ where: { idempotencyKey: data.idempotencyKey } });
        if (existing) return existing;
      }

      // 1. Resolve & Validate Account using AccountService rules
      const chequeDetails = {
        chequeNumber: data.chequeNumber,
        chequeDate: data.chequeDate,
        bankName: data.bankName
      };
      const account = await AccountService.validateAccountForPayment(
        data.method || resolvedPaymentMode,
        sourceId,
        data.franchiseId || null,
        chequeDetails,
        tx
      );
      if (operationKind(account) === 'ONLINE') {
        // Customer money counts as received online only when Razorpay says so.
        // A vendor's refund, or a payment made by HQ, carries a reference instead.
        if (flow === 'IN' && status === 'PAID' && data.entityType !== 'VENDOR' && !data[VERIFIED_ONLINE]) {
          throw new PaymentValidationError('ONLINE_NOT_VERIFIED', 'An online payment is recorded only after Razorpay confirms it. Use "Collect online", or choose Cash or Credit.');
        }
        resolvedPaymentMode = 'ONLINE';
      }

      // A vendor is paid (or refunds) through an account of its own branch.
      if ((data.entityType || (flow === 'OUT' ? 'VENDOR' : '')) === 'VENDOR' && entityId && account) {
        const vendor = await tx.vendor.findUnique({ where: { id: entityId }, select: { franchiseId: true } });
        if (vendor && (await ownerKeyOf(vendor.franchiseId, tx)) !== (await ownerKeyOf(account.franchiseId, tx))) {
          throw new PaymentValidationError('INVALID_ACCOUNT_FOR_PAYMENT_MODE', `"${account.name}" belongs to a different branch than this vendor. Choose an account of the vendor's own branch.`);
        }
      }

      if (data.vendorInvoiceId) {
        const bill = await tx.vendorInvoice.findUnique({ where: { id: data.vendorInvoiceId } });
        if (!bill || bill.vendorId !== vendorId) throw new PaymentValidationError('BILL_VENDOR_MISMATCH', 'This bill does not belong to this vendor.');
        const outstanding = await readBillOutstanding(tx, bill);
        if (flow === 'OUT' && status === 'PAID' && !data.allowOverpayment && amount > outstanding + 0.01) {
          throw new PaymentValidationError('PAYMENT_EXCEEDS_OUTSTANDING', `Invalid payment amount: ₹${amount} exceeds the outstanding balance (₹${outstanding.toFixed(2)}) on this bill.`);
        }
      }

      // 2. Balance check for OUTFLOW + PAID
      if (flow === 'OUT' && status === 'PAID') {
        if (!account) throw new PaymentValidationError('INVALID_ACCOUNT_FOR_PAYMENT_MODE', `Source account not found.`);
        if (account.balance < amount) {
          throw new PaymentValidationError('INSUFFICIENT_FUNDS', `Insufficient balance in ${account.name}. Available: ₹${account.balance}`);
        }
      }

      // 2b. Overpayment guard for a TRUE legacy single-invoice call — only
      // when the caller sent `data.invoiceId` directly and no `allocations`
      // field at all. Untouched from before this feature existed: `amount`
      // IS the invoice's paid amount here, there's no separate figure to
      // reconcile it against. Also resolves the Order this Invoice belongs
      // to — Payment.orderId is what franchise-scoped queries
      // (FinanceService.getPayments) key off, so a Payment with invoiceId
      // set but orderId left null would silently vanish from any
      // franchise-filtered Payments list.
      let orderIdForInvoice: string | undefined;
      // Two receipts for one invoice run one after the other, so the second
      // is checked against the balance the first one left.
      const invoicesToLock = [...new Set([data.invoiceId, ...(rawAllocations || []).map(a => a.invoiceId)].filter((id): id is string => typeof id === 'string' && !!id))].sort();
      for (const id of invoicesToLock) await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ${id} FOR UPDATE`;
      if (data.invoiceId && !rawAllocations) {
        const invoiceForGuard = await tx.invoice.findUnique({ where: { id: data.invoiceId } });
        if (!invoiceForGuard) throw new Error('Invoice not found.');
        // A cancelled invoice's balance can still read as > 0 (cancelInvoice
        // only permits cancelling an invoice with zero active payments, so
        // nothing here retroactively zeroes finalAmount) — without this
        // check a stale UI or a direct API call could record a real Payment
        // (and CustomerLedger entry, and account balance movement) against
        // a bill that no longer represents a valid sale. Checked before any
        // of Payment/CustomerLedger/account-balance writes below.
        if (invoiceForGuard.status === 'CANCELLED') {
          throw new PaymentValidationError(
            'INVOICE_CANCELLED',
            'Cannot receive payment for a cancelled invoice.'
          );
        }
        orderIdForInvoice = invoiceForGuard.orderId;
        if (flow === 'IN' && status === 'PAID') {
          const alreadyPaid = await this.getInvoicePaidAmount(tx, data.invoiceId);
          const outstanding = invoiceForGuard.finalAmount - alreadyPaid;
          if (amount > outstanding + 0.01) {
            throw new Error(`Invalid payment amount: ₹${amount} exceeds the outstanding balance (₹${outstanding.toFixed(2)}) on this invoice.`);
          }
        }
      }

      // 2c. Allocation-based receipt validation — runs for ANY caller using
      // `allocations`, whether it's a single entry (the new UI's one-invoice
      // case, still normalized into Payment.invoiceId below via
      // singleInvoiceId) or a true multi-invoice (2+) list. Unlike the bare
      // `invoiceId` path above, a caller stating `allocations` is asserting
      // a distinct per-invoice figure that must actually reconcile with the
      // payment amount — never trust it. Every invoice is re-fetched here
      // (inside the transaction) and re-validated: belongs to the same
      // party as this payment's entityId, not cancelled, allocation within
      // [0, outstanding], and the allocations must sum to exactly the
      // payment amount. All of this runs BEFORE the Payment row (and
      // therefore any PaymentAllocation row) is created, so a rejected
      // request writes nothing at all.
      if (rawAllocations && flow === 'IN' && status === 'PAID') {
        const seen = new Set<string>();
        let allocatedTotal = 0;
        for (const alloc of rawAllocations!) {
          const allocAmount = parseFloat(alloc.amount as any);
          if (!alloc.invoiceId || seen.has(alloc.invoiceId)) {
            throw new PaymentValidationError('DUPLICATE_ALLOCATION', 'Each invoice may only be allocated once in a single receipt.');
          }
          seen.add(alloc.invoiceId);
          if (!(allocAmount > 0)) {
            throw new PaymentValidationError('INVALID_ALLOCATION_AMOUNT', 'Each invoice allocation must be a positive amount.');
          }

          const invoiceForGuard = await tx.invoice.findUnique({
            where: { id: alloc.invoiceId },
            include: { order: { select: { customerId: true, partyId: true, partyType: true } } },
          });
          if (!invoiceForGuard) {
            throw new PaymentValidationError('INVOICE_NOT_FOUND', `Invoice ${alloc.invoiceId} not found.`);
          }
          if (invoiceForGuard.status === 'CANCELLED') {
            throw new PaymentValidationError(
              'INVOICE_CANCELLED',
              'Cannot receive payment for a cancelled invoice.'
            );
          }
          // Cross-customer guard: an invoice's owner is its Order's
          // partyId (or customerId, for the CUSTOMER party type — the same
          // fallback the Payment-In page's own invoice filter already
          // uses), and it must match this payment's entityId exactly.
          const order = invoiceForGuard.order as any;
          const ownerId = order?.partyType === 'CUSTOMER' ? (order?.partyId || order?.customerId) : order?.partyId;
          if (!entityId || ownerId !== entityId) {
            throw new PaymentValidationError(
              'INVOICE_PARTY_MISMATCH',
              `Invoice ${alloc.invoiceId} does not belong to the selected party.`
            );
          }

          const alreadyPaid = await this.getInvoicePaidAmount(tx, alloc.invoiceId);
          const outstanding = invoiceForGuard.finalAmount - alreadyPaid;
          if (allocAmount > outstanding + 0.01) {
            throw new PaymentValidationError(
              'ALLOCATION_EXCEEDS_OUTSTANDING',
              `Invalid allocation: ₹${allocAmount} exceeds the outstanding balance (₹${outstanding.toFixed(2)}) on invoice ${alloc.invoiceId}.`
            );
          }
          allocatedTotal += allocAmount;
          // A single-entry allocations list still populates Payment.orderId
          // directly (see singleInvoiceId/Payment.create below) — capture it
          // here since this loop already fetched the invoice.
          if (!isMultiInvoice) orderIdForInvoice = invoiceForGuard.orderId;
        }
        if (Math.abs(allocatedTotal - amount) > 0.01) {
          throw new PaymentValidationError(
            'ALLOCATION_TOTAL_MISMATCH',
            `Total allocation (₹${allocatedTotal.toFixed(2)}) must equal the payment amount (₹${amount.toFixed(2)}).`
          );
        }
      }

      // 3. Generate Payment Number
      // NOTE: was previously `data.entityType === 'VENDOR' || flow === 'OUT'`, which
      // mislabeled every non-vendor outflow (payroll, expenses, franchise settlements)
      // as a vendor payment (VPAY-prefixed number sharing the vendor daily counter).
      const isVendorPayment = data.entityType === 'VENDOR';
      const paymentNumber = await this.generatePaymentNumber(tx, isVendorPayment);

      // 4. Create the payment record
      const payment = await tx.payment.create({
        data: {
          paymentNumber,
          paidAmount: amount,
          // Persisted direction (audit C-07) — cancellation reverses exactly this.
          flow,
          type: paymentType as any,
          sourceModule: sourceModule as any,
          linkedDocType: linkedDocType as any,
          linkedDocId: linkedDocId,
          vendorInvoiceId: data.vendorInvoiceId,
          // A multi-invoice receipt (isMultiInvoice) doesn't belong to one
          // Invoice/Order, so both stay null here — its per-invoice
          // attribution lives in the PaymentAllocation rows created below.
          invoiceId: !isMultiInvoice ? (singleInvoiceId || undefined) : undefined,
          orderId: !isMultiInvoice ? (data.orderId || orderIdForInvoice || undefined) : undefined,
          entityType: data.entityType || (flow === 'OUT' ? 'VENDOR' : 'CUSTOMER'),
          entityId: entityId,
          paymentMode: resolvedPaymentMode as any,
          transactionRef: data.reference || data.note || undefined,
          status,
          accountId: account?.id ?? undefined,
          createdBy: data.createdBy,
          idempotencyKey: data.idempotencyKey || undefined,
          createdAt: paymentDate,
        },
      });

      // 4b. Multi-invoice receipt: persist the per-invoice split validated
      // in step 2c. Each invoice's own status is recomputed in step 5b
      // below using FinanceService.getInvoicePaidAmount, which already
      // includes these rows.
      if (isMultiInvoice) {
        await tx.paymentAllocation.createMany({
          data: rawAllocations!.map((alloc) => ({
            paymentId: payment.id,
            invoiceId: alloc.invoiceId,
            amount: parseFloat(alloc.amount as any),
          })),
        });
      }

      // 5. If this is a Vendor Payment, record in VendorLedger (CREDIT)
      // NOTE: was previously `data.entityType === 'VENDOR' || flow === 'OUT'`, which
      // caused any outgoing payment (e.g. payroll, entityType: 'EMPLOYEE') to write an
      // orphaned VendorLedger row keyed by a non-vendor id. Every real vendor-payment
      // call site already passes entityType: 'VENDOR' explicitly, so this fallback
      // was both unnecessary and incorrect.
      if (vendorId) {
        await postVendorLedger(tx, {
          vendorId,
          type: flow === 'OUT' ? 'DEBIT' : 'CREDIT',
          amount,
          sourceModule: sourceModule as any,
          referenceType: data.type === 'ADVANCE' ? 'ADVANCE' : (data.type === 'REFUND' ? 'REFUND' : 'PAYMENT'),
          referenceId: payment.id,
          invoiceId: data.vendorInvoiceId,
          accountId: account?.id,
          paymentMode: resolvedPaymentMode as any,
          note: data.note || `Payment #${paymentNumber} recorded`,
          createdAt: paymentDate
        });
        // Bill and order status. A caller with its own transaction still has
        // an order to update and does this at its end.
        if (!data.tx) await syncVendorSettlement(tx, vendorId);
      }

      // 5a. If this is a Customer Payment, record in CustomerLedger. CREDIT
      // for an inflow (they paid us, reducing what they owe — mirrors the
      // DEBIT=owed-to-us/CREDIT=paid-to-us convention CustomerService.create's
      // opening-balance entry already establishes), DEBIT for an outflow
      // (e.g. a refund, which increases what we owe them). Only fires on an
      // exact 'CUSTOMER' match — same reasoning as the VendorLedger block
      // above: CustomerLedger.customerId is a required FK into Customer, so
      // a DEALER/FRANCHISE entityId here would violate it.
      if (data.entityType === 'CUSTOMER') {
        const customerId = entityId;
        if (customerId) {
          await tx.customerLedger.create({
            data: {
              customerId,
              type: flow === 'IN' ? 'CREDIT' : 'DEBIT',
              amount,
              paymentMode: resolvedPaymentMode as any,
              referenceType: 'PAYMENT',
              referenceId: payment.id,
              accountId: account?.id,
              note: data.note || `Payment #${paymentNumber} recorded`,
              createdAt: paymentDate,
            },
          });
        }
      }

      // 5b. Customer payment against a Tax Invoice — recompute paid/
      // outstanding/status from the actual sum of Payment (+ PaymentAllocation
      // for a multi-invoice receipt) rows every time (never trust a client-
      // supplied status), and mirror it onto the Order the Invoice belongs
      // to so both records agree. This is the ONLY place a Tax Invoice's
      // payment status is allowed to change — it is never settable directly
      // by the frontend. Multi-invoice receipts recompute EVERY allocated
      // invoice, not just one.
      const invoiceIdsToRecompute = isMultiInvoice
        ? rawAllocations!.map((a) => a.invoiceId)
        : (singleInvoiceId ? [singleInvoiceId] : []);
      if (invoiceIdsToRecompute.length > 0 && status === 'PAID') {
        for (const invId of invoiceIdsToRecompute) {
          const invoiceRow = await tx.invoice.findUnique({ where: { id: invId } });
          if (!invoiceRow) continue;
          const paidSoFar = await this.getInvoicePaidAmount(tx, invId);
          // 'PARTIAL' (not 'PARTIALLY_PAID') to match the existing status
          // vocabulary already used by /sales/invoices' status badge map.
          const newStatus = paidSoFar >= invoiceRow.finalAmount - 0.01
            ? 'PAID'
            : paidSoFar > 0
              ? 'PARTIAL'
              : 'UNPAID';
          await tx.invoice.update({ where: { id: invId }, data: { status: newStatus } });
          await tx.order.update({ where: { id: invoiceRow.orderId }, data: { paymentStatus: newStatus } });
          if (flow === 'IN') {
            const share = isMultiInvoice ? parseFloat(rawAllocations!.find((a) => a.invoiceId === invId)!.amount as any) : amount;
            await applyInvoiceReceiptToOrder(tx, payment, invId, share);
          }
        }
      }

      // A return credit settles its bill without money moving.
      if (status === 'SUCCESS' && flow === 'IN' && data.orderId && !invoiceIdsToRecompute.length) {
        const bill = await tx.invoice.findUnique({ where: { orderId: data.orderId } });
        if (bill && bill.status !== 'CANCELLED') {
          const settled = await this.getInvoicePaidAmount(tx, bill.id);
          const newStatus = settled >= bill.finalAmount - 0.01 ? 'PAID' : 'PARTIAL';
          await tx.invoice.update({ where: { id: bill.id }, data: { status: newStatus } });
          await tx.order.update({ where: { id: bill.orderId }, data: { paymentStatus: newStatus } });
        }
      }

      // 5. Update account balance — ONLY if status is PAID
      if (account && status === 'PAID') {
        await AccountService.adjustBalance(
          tx,
          account.id,
          amount,
          flow === 'IN' ? 'INFLOW' : 'OUTFLOW'
        );
      }

      if (paymentDate && paymentDate.getTime() < Date.now() - 60 * 60 * 1000) {
        await writeAuditLog(tx, {
          module: 'FINANCE',
          action: 'PAYMENT_BACKDATED',
          recordId: payment.id,
          newValue: { paymentNumber, amount, effectiveDate: paymentDate.toISOString() },
          actor: { label: data.createdBy || null }
        });
      }

      return payment;
    };

    if (data.tx) {
      return operation(data.tx);
    }

    try {
      return await prisma.$transaction(async (tx) => operation(tx));
    } catch (err: any) {
      // True concurrent race: two requests both passed the idempotency
      // check (step 0) before either committed, and the loser hit the
      // idempotencyKey unique constraint, aborting its transaction. Query
      // with a fresh (non-aborted) client for the winner's row rather than
      // surfacing this as a failure to a legitimate retry.
      if (data.idempotencyKey && err?.code === 'P2002') {
        const winner = await prisma.payment.findUnique({ where: { idempotencyKey: data.idempotencyKey } });
        if (winner) return winner;
      }
      throw err;
    }
  }

  /**
   * Internal Fund Transfer (Cash to Bank, etc)
   */
  static async transferFunds(data: { fromAccountId: string, toAccountId: string, amount: number, note?: string, createdBy?: string, actor?: ActingUser }) {
    // Audit H-13: validate before touching anything. A negative amount used to
    // run the transfer backwards AND skip the balance check.
    const amount = requirePositiveAmount(data.amount, 'Transfer amount');
    if (typeof data.fromAccountId !== 'string' || typeof data.toAccountId !== 'string' || !data.fromAccountId || !data.toAccountId) {
      throw new AppError('Source and destination accounts are required.', 400);
    }
    if (data.fromAccountId === data.toAccountId) {
      throw new AppError('Source and destination accounts must be different.', 400);
    }
    if (!data.actor) throw new AppError('Unauthorized', 401);

    return prisma.$transaction(async (tx) => {
      // Lock both accounts in a fixed order (no deadlock between opposite transfers).
      for (const id of [data.fromAccountId, data.toAccountId].sort()) {
        await tx.$queryRaw`SELECT id FROM "Account" WHERE id = ${id} FOR UPDATE`;
      }
      const fromAcc = await tx.account.findUnique({ where: { id: data.fromAccountId } });
      const toAcc = await tx.account.findUnique({ where: { id: data.toAccountId } });

      if (!fromAcc || !toAcc) throw new AppError("Source or Destination account not found", 404);
      if (fromAcc.status !== 'ACTIVE' || toAcc.status !== 'ACTIVE') throw new AppError('Both accounts must be active.', 400);

      // Ownership: the caller must own both accounts, and money may only move
      // between accounts of the SAME owner (franchise ↔ HQ settlement has its
      // own documented flows; a "transfer" must not bypass them).
      await assertCanActOnFranchise(data.actor, fromAcc.franchiseId, 'source account', tx);
      await assertCanActOnFranchise(data.actor, toAcc.franchiseId, 'destination account', tx);
      if ((await ownerKeyOf(fromAcc.franchiseId, tx)) !== (await ownerKeyOf(toAcc.franchiseId, tx))) {
        throw new AppError('Transfers are only allowed between accounts of the same franchise/HQ.', 403);
      }

      if (!(await AccountService.debitIfSufficient(tx, fromAcc.id, amount))) {
        throw new AppError(`Insufficient balance in ${fromAcc.name}`, 400);
      }
      await AccountService.adjustBalance(tx, toAcc.id, amount, 'INFLOW');

      const pNum = await this.generatePaymentNumber(tx);

      // 1. Outflow from source
      await tx.payment.create({
        data: {
          paymentNumber: pNum,
          paidAmount: amount,
          flow: 'OUT',
          type: 'INTERNAL_TRANSFER' as any,
          sourceModule: 'TRANSFER' as any,
          linkedDocType: 'TRANSFER' as any,
          paymentMode: modeOfAccount(fromAcc.type),
          status: 'PAID',
          accountId: fromAcc.id,
          transactionRef: `Transfer to ${toAcc.name}. ${data.note || ''}`,
          entityType: 'ACCOUNT',
          entityId: toAcc.id,
          createdBy: data.createdBy
        }
      });

      // 2. Inflow to destination
      await tx.payment.create({
        data: {
          paymentNumber: pNum + "-IN", // Sub-ref
          paidAmount: amount,
          flow: 'IN',
          type: 'INTERNAL_TRANSFER' as any,
          sourceModule: 'TRANSFER' as any,
          linkedDocType: 'TRANSFER' as any,
          paymentMode: modeOfAccount(toAcc.type),
          status: 'PAID',
          accountId: toAcc.id,
          transactionRef: `Transfer from ${fromAcc.name}. ${data.note || ''}`,
          entityType: 'ACCOUNT',
          entityId: fromAcc.id,
          createdBy: data.createdBy
        }
      });

      // 3. Balances were already moved atomically above.
      await writeAuditLog(tx, {
        module: 'FINANCE',
        action: 'FUND_TRANSFER',
        recordId: pNum,
        newValue: { fromAccountId: fromAcc.id, toAccountId: toAcc.id, amount, note: data.note || null },
        actor: data.actor
      });

      return { success: true, paymentNumber: pNum };
    });
  }

  /**
   * Payment Cancellation (Soft Delete + Reversal Entry)
   */
  static async cancelPayment(
    paymentId: string,
    actor?: (ActingUser & { label?: string | null }) | null,
    reason?: string,
    gatewayRefunded = false
  ) {
    // Audit C-07. The previous version guessed the direction from entityType
    // (wrong for vendor refunds, customer refunds, payroll, transfers),
    // never reversed vendor/franchise ledgers, and left invoices, bills, POs,
    // expenses and payslips marked paid. This version:
    //  - row-locks the payment (concurrent/double cancels serialize; a repeat
    //    is a no-op that reports alreadyCancelled — idempotent);
    //  - reverses the cash/bank movement using the PERSISTED flow (legacy rows
    //    without a classifiable flow are refused, never guessed);
    //  - reverses vendor, customer and franchise sub-ledger postings;
    //  - recomputes every linked document's paid status;
    //  - does all of it in one transaction, with an audit record.
    const label = actor?.label || actor?.userId || 'SYSTEM';
    return prisma.$transaction(async (tx) => {
      const peek = await tx.payment.findUnique({ where: { id: paymentId }, select: { type: true, paymentNumber: true } });
      if (!peek) throw new AppError('Payment not found', 404);
      // Lock this payment — and, for an internal transfer, its sibling leg —
      // in a fixed (id-sorted) order so cancelling the two legs concurrently
      // cannot deadlock.
      const lockIds = [paymentId];
      if (peek.type === 'INTERNAL_TRANSFER' && peek.paymentNumber) {
        const siblingNumber = peek.paymentNumber.endsWith('-IN') ? peek.paymentNumber.slice(0, -3) : `${peek.paymentNumber}-IN`;
        const sib = await tx.payment.findUnique({ where: { paymentNumber: siblingNumber }, select: { id: true } });
        if (sib) lockIds.push(sib.id);
      }
      for (const lockId of [...lockIds].sort()) {
        await tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${lockId} FOR UPDATE`;
      }
      const original = await tx.payment.findUniqueOrThrow({ where: { id: paymentId } });

      if (actor) {
        await assertCanActOnFranchise(actor, await this.paymentOwnerFranchiseId(tx, original), 'payment', tx);
        if (original.sourceModule === 'FRANCHISE' && original.approvedBy && !isSuperAdmin(actor)) {
          throw new AppError('HQ has already confirmed receipt of this payment; only HQ can cancel it.', 403);
        }
      }

      if (original.isCancelled) return { success: true, alreadyCancelled: true, paymentId };
      if (original.type === 'REVERSAL') throw new AppError('A reversal entry cannot itself be cancelled.', 400);

      // An internal transfer is two rows (OUT leg + "-IN" leg); cancelling
      // either cancels both so the two accounts stay balanced.
      if (original.idempotencyKey?.startsWith('rzp:') && !gatewayRefunded) {
        throw new AppError('This was paid through Razorpay. Refund it from Cash & Online, so the customer gets the money back.', 409);
      }
      if (original.idempotencyKey?.startsWith('hq-receipt:')) {
        throw new AppError('Cancel the original franchise payment to reverse both accounts.', 409);
      }
      const legs: any[] = [original];
      // Money Razorpay put straight into HQ's account has no branch leg to pair with.
      if (original.sourceModule === 'FRANCHISE' && original.approvedBy && !original.reversalOfPaymentId && original.flow !== 'IN') {
        const receipt = await tx.payment.findUnique({ where: { idempotencyKey: `hq-receipt:${original.id}` } });
        if (!receipt || receipt.isCancelled || receipt.paidAmount !== original.paidAmount || receipt.flow !== 'IN') {
          throw new AppError('Reconcile the HQ receipt before cancelling this payment.', 409);
        }
        legs.push(receipt);
      }
      if (original.type === 'INTERNAL_TRANSFER' && original.paymentNumber) {
        const siblingNumber = original.paymentNumber.endsWith('-IN')
          ? original.paymentNumber.slice(0, -3)
          : `${original.paymentNumber}-IN`;
        const sibling = await tx.payment.findUnique({ where: { paymentNumber: siblingNumber } });
        if (sibling) {
          // Already locked above (id-sorted together with the original).
          if (actor) await assertCanActOnFranchise(actor, await this.paymentOwnerFranchiseId(tx, sibling), 'payment', tx);
          if (!sibling.isCancelled) legs.push(sibling);
        }
      }

      // Refuse before writing anything if any posted leg has no known direction.
      for (const leg of legs) {
        if (isPostedPayment(leg.status) && leg.accountId && !resolvePaymentFlow(leg)) {
          throw new AppError(
            `Payment ${leg.paymentNumber || leg.id} predates direction tracking and could not be classified automatically. Set its "flow" (IN/OUT) after accounting review before cancelling it.`,
            409
          );
        }
      }

      const vendorIds: string[] = [...new Set<string>(legs.filter(leg => leg.entityType === 'VENDOR' && leg.entityId).map(leg => leg.entityId))].sort();
      for (const id of vendorIds) await lockVendor(tx, id);
      const reversed: Array<{ paymentId: string; flow: string | null; amount: number; accountId: string | null }> = [];
      for (const leg of legs) {
        const claim = await tx.payment.updateMany({
          where: { id: leg.id, isCancelled: false },
          data: { isCancelled: true, cancelledAt: new Date() }
        });
        if (claim.count === 0) continue;

        const flow = resolvePaymentFlow(leg);
        const posted = isPostedPayment(leg.status);
        const amount = leg.paidAmount;

        if (posted && leg.accountId && flow) {
          if (flow === 'IN') {
            // Undoing a receipt takes the money back out of the account.
            if (!(await AccountService.debitIfSufficient(tx, leg.accountId, amount))) {
              throw new AppError(`Cannot cancel payment ${leg.paymentNumber || leg.id}: reversing it would overdraw the receiving account. Fund the account first.`, 409);
            }
          } else {
            await AccountService.adjustBalance(tx, leg.accountId, amount, 'INFLOW');
          }
          await tx.payment.create({
            data: {
              paymentNumber: await this.generatePaymentNumber(tx),
              type: 'REVERSAL' as any,
              flow: flow === 'IN' ? 'OUT' : 'IN',
              sourceModule: leg.sourceModule,
              linkedDocType: leg.linkedDocType,
              linkedDocId: leg.linkedDocId,
              paidAmount: amount,
              paymentMode: leg.paymentMode,
              status: 'PAID',
              accountId: leg.accountId,
              transactionRef: `REVERSAL of ${leg.paymentNumber || leg.id}${reason ? ` — ${reason}` : ''}`,
              reversalOfPaymentId: leg.id,
              entityType: leg.entityType,
              entityId: leg.entityId,
              createdBy: label
            }
          });
        }

        // A franchise payment that HQ confirmed was also credited to an HQ
        // account (franchise-order.service stores that account id in
        // reversalOfPaymentId); that inflow must come back out too.
        if (posted && leg.sourceModule === 'FRANCHISE' && leg.approvedBy && leg.reversalOfPaymentId) {
          const hqAccount = await tx.account.findUnique({ where: { id: leg.reversalOfPaymentId }, select: { id: true } });
          if (hqAccount && !(await AccountService.debitIfSufficient(tx, hqAccount.id, amount))) {
            throw new AppError(`Cannot cancel payment ${leg.paymentNumber || leg.id}: the HQ account that received it has insufficient balance.`, 409);
          }
        }

        await this.reversePaymentSubLedgers(tx, leg, label);
        await this.recomputeDocumentsAfterPaymentCancel(tx, leg, flow);
        reversed.push({ paymentId: leg.id, flow, amount, accountId: leg.accountId });
      }
      for (const id of vendorIds) await syncVendorSettlement(tx, id);

      await writeAuditLog(tx, {
        module: 'FINANCE',
        action: 'PAYMENT_CANCELLED',
        recordId: original.id,
        oldValue: { paymentNumber: original.paymentNumber, amount: original.paidAmount, status: original.status, sourceModule: original.sourceModule },
        newValue: { reason: reason || null, reversed },
        actor: actor ? { userId: actor.userId, role: actor.role, franchiseId: actor.franchiseId ?? null, label: actor.label } : { label }
      });

      return { success: true, paymentId: original.id, reversed };
    });
  }

  /** Franchise that owns a payment: its account's owner, else its order's, else its expense's. */
  private static async paymentOwnerFranchiseId(tx: any, p: any): Promise<string | null> {
    if (p.accountId) {
      const acc = await tx.account.findUnique({ where: { id: p.accountId }, select: { franchiseId: true } });
      if (acc) return acc.franchiseId;
    }
    if (p.orderId) {
      const order = await tx.order.findUnique({ where: { id: p.orderId }, select: { franchiseId: true } });
      if (order) return order.franchiseId;
    }
    if (p.linkedDocType === 'EXPENSE_BILL' && p.linkedDocId) {
      const exp = await tx.expense.findUnique({ where: { id: p.linkedDocId }, select: { franchiseId: true } });
      if (exp) return exp.franchiseId;
    }
    return null;
  }

  /**
   * Nets and reverses every sub-ledger row a payment posted. Vendor and
   * customer rows are keyed by payment id (createPayment); netting includes
   * earlier reversals, so a repeat call posts nothing.
   */
  private static async reversePaymentSubLedgers(tx: any, p: any, label: string) {
    const note = `Reversal — Payment #${p.paymentNumber || p.id} cancelled`;

    const vendorRows = await tx.vendorLedger.findMany({ where: { referenceId: p.id } });
    const netByVendor = new Map<string, number>();
    for (const r of vendorRows) {
      netByVendor.set(r.vendorId, (netByVendor.get(r.vendorId) || 0) + (r.type === 'CREDIT' ? r.amount : -r.amount));
    }
    for (const [vendorId, net] of netByVendor) {
      const amount = Math.round(Math.abs(net) * 100) / 100;
      if (amount < 0.01) continue;
      const all = await tx.vendorLedger.findMany({ where: { vendorId }, select: { type: true, amount: true } });
      const balance = all.reduce((s: number, e: any) => s + (e.type === 'CREDIT' ? e.amount : -e.amount), 0);
      const type = net > 0 ? 'DEBIT' : 'CREDIT';
      await tx.vendorLedger.create({
        data: {
          vendorId,
          type,
          amount,
          balanceAfterTransaction: type === 'CREDIT' ? balance + amount : balance - amount,
          sourceModule: 'FINANCE',
          referenceType: 'ADJUSTMENT',
          referenceId: p.id,
          invoiceId: p.vendorInvoiceId || undefined,
          paymentMode: p.paymentMode || 'CASH',
          note: `${note} (by ${label})`
        }
      });
    }

    await this.reverseCustomerLedgerEntries(tx, { referenceId: p.id, referenceTypes: ['PAYMENT'], note });

    // An HQ receipt on a franchise order's invoice credited the franchise,
    // keyed by the payment id.
    const onFranchise = await tx.franchiseLedger.groupBy({ by: ['franchiseId', 'type'], where: { referenceId: p.id }, _sum: { amount: true } });
    for (const franchiseId of new Set<string>(onFranchise.map((r: any) => r.franchiseId))) {
      const of = (type: string) => onFranchise.find((r: any) => r.franchiseId === franchiseId && r.type === type)?._sum.amount || 0;
      if (p.sourceModule !== 'FRANCHISE') {
        await postFranchiseLedger(tx, { franchiseId, change: of('CREDIT') - of('DEBIT'), referenceType: FranchiseLedgerRefType.ADJUSTMENT, referenceId: p.id, note });
      }
    }

    // Franchise payments post a CREDIT keyed by the order number (not the
    // payment id), so reverse by amount, keyed to this payment for idempotency.
    if (p.sourceModule === 'FRANCHISE' && p.entityType === 'FRANCHISE' && p.entityId && isPostedPayment(p.status)) {
      const already = await tx.franchiseLedger.findFirst({ where: { referenceId: p.id, referenceType: 'ADJUSTMENT' } });
      if (!already) {
        const franchise = await tx.franchise.findUnique({ where: { id: p.entityId }, select: { outstandingAmount: true } });
        if (franchise) {
          const newOutstanding = (franchise.outstandingAmount || 0) + p.paidAmount;
          await tx.franchiseLedger.create({
            data: {
              franchiseId: p.entityId,
              type: LedgerType.DEBIT,
              amount: p.paidAmount,
              balanceAfter: newOutstanding,
              referenceType: FranchiseLedgerRefType.ADJUSTMENT,
              referenceId: p.id,
              note
            }
          });
          await tx.franchise.update({ where: { id: p.entityId }, data: { outstandingAmount: newOutstanding } });
        }
      }
    }
  }

  /** Recomputes paid status of everything a (now cancelled) payment settled. */
  private static async recomputeDocumentsAfterPaymentCancel(tx: any, p: any, flow: string | null) {
    // Customer tax invoices (direct, allocated, or via the order).
    const invoiceIds = new Set<string>();
    if (p.invoiceId) invoiceIds.add(p.invoiceId);
    const allocs = await tx.paymentAllocation.findMany({ where: { paymentId: p.id }, select: { invoiceId: true } });
    allocs.forEach((a: any) => invoiceIds.add(a.invoiceId));
    if (p.orderId) {
      const inv = await tx.invoice.findUnique({ where: { orderId: p.orderId }, select: { id: true } });
      if (inv) invoiceIds.add(inv.id);
    }
    for (const id of invoiceIds) {
      const inv = await tx.invoice.findUnique({ where: { id } });
      if (!inv || inv.status === 'CANCELLED') continue;
      const paid = await this.getInvoicePaidAmount(tx, id);
      const status = paid >= inv.finalAmount - 0.01 ? 'PAID' : paid > 0 ? 'PARTIAL' : 'UNPAID';
      await tx.invoice.update({ where: { id }, data: { status } });
      await tx.order.update({ where: { id: inv.orderId }, data: { paymentStatus: status } });
      const franchiseOrder = await franchiseOrderOfInvoice(tx, id);
      if (franchiseOrder) await syncFranchiseOrderPaid(tx, franchiseOrder.id);
    }
    if (p.orderId && invoiceIds.size === 0) {
      const order = await tx.order.findUnique({ where: { id: p.orderId } });
      if (order && order.status !== 'CANCELLED') {
        const agg = await tx.payment.aggregate({ where: { orderId: order.id, status: 'PAID', isCancelled: false }, _sum: { paidAmount: true } });
        const paid = agg._sum.paidAmount || 0;
        await tx.order.update({ where: { id: order.id }, data: { paymentStatus: paid >= order.totalAmount - 0.01 ? 'PAID' : paid > 0 ? 'PARTIAL' : 'UNPAID' } });
      }
    }

    // Vendor bill.
    let poId: string | null = null;
    if (p.vendorInvoiceId) {
      const vInv = await tx.vendorInvoice.findUnique({ where: { id: p.vendorInvoiceId } });
      if (vInv) {
        poId = vInv.poId;
        const agg = await tx.payment.aggregate({ where: { vendorInvoiceId: vInv.id, status: 'PAID', isCancelled: false }, _sum: { paidAmount: true } });
        const settled = (agg._sum.paidAmount || 0) + (vInv.advanceApplied || 0);
        if (vInv.status === 'PAID' && settled < vInv.amount - 0.01) {
          await tx.vendorInvoice.update({ where: { id: vInv.id }, data: { status: 'PENDING' } });
        }
      }
    } else if (p.linkedDocType === 'PO' && p.linkedDocId) {
      const po = await tx.procurementOrder.findFirst({ where: { OR: [{ id: p.linkedDocId }, { poNumber: p.linkedDocId }] }, select: { id: true } });
      poId = po?.id || null;
    }
    // Purchase order paid/balance (money that went OUT to the vendor).
    if (poId && flow === 'OUT' && isPostedPayment(p.status)) {
      const po = await tx.procurementOrder.findUnique({ where: { id: poId } });
      if (po) {
        const dec = Math.min(p.paidAmount, po.paid || 0);
        const newPaid = Number(((po.paid || 0) - dec).toFixed(2));
        const newBalance = Math.max(0, Number((po.totalAmount - newPaid).toFixed(2)));
        await tx.procurementOrder.update({
          where: { id: po.id },
          data: {
            paid: newPaid,
            balance: newBalance,
            // A cancelled advance is no longer paid nor reserved against the PO.
            ...(p.type === 'ADVANCE' ? {
              advancePaid: Math.max(0, (po.advancePaid || 0) - p.paidAmount),
              advanceApplied: Math.max(0, (po.advanceApplied || 0) - p.paidAmount)
            } : {}),
            status: po.status === 'CLOSED' && newBalance > 0.01 ? 'RECEIVED' : po.status
          }
        });
      }
    }

    // Expense bill.
    if (p.linkedDocType === 'EXPENSE_BILL' && p.linkedDocId) {
      const exp = await tx.expense.findUnique({ where: { id: p.linkedDocId } });
      if (exp) {
        const newPaid = Math.max(0, Number((exp.paidAmount - p.paidAmount).toFixed(2)));
        await tx.expense.update({
          where: { id: exp.id },
          data: {
            paidAmount: newPaid,
            status: exp.isCancelled ? exp.status : newPaid >= exp.amount - 0.01 ? 'PAID' : newPaid > 0 ? 'PARTIAL' : 'UNPAID'
          }
        });
      }
    }

    // Payslip.
    if (p.linkedDocType === 'PAYSLIP' && p.linkedDocId) {
      await tx.payslip.updateMany({ where: { id: p.linkedDocId, status: 'PAID' }, data: { status: 'PENDING', paidAt: null } });
    }

    // Franchise order (franchise payments are linked by order number).
    if (p.sourceModule === 'FRANCHISE' && p.linkedDocId) {
      const fo = await tx.franchiseOrder.findFirst({ where: { OR: [{ orderNumber: p.linkedDocId }, { id: p.linkedDocId }] } });
      if (fo) await syncFranchiseOrderPaid(tx, fo.id);
    }
  }

  // Throws unless `batchNumber` is a sellable lot of this exact inventory item
  // (seller's own stock) with at least `requiredBaseQty` left. The checks run
  // most-specific first so the operator gets an actionable reason.
  private static async assertSellableBatch(tx: any, invItem: any, prodName: string, batchNumber: string, requiredBaseQty: number, unitLabel: string) {
    const rows = await tx.inventoryBatch.findMany({
      where: { inventoryItemId: invItem.id, batchNumber },
      select: { currentQty: true, status: true, expDate: true },
    });
    if (rows.length === 0) {
      throw new Error(`Invalid batch number "${batchNumber}" for "${prodName}". Please select an available batch from inventory for the selected product.`);
    }
    const sellable = rows.filter((b: any) =>
      b.status === 'APPROVED' && b.currentQty > 0 && !isLotExpired(b.expDate));
    if (sellable.length === 0) {
      const withStock = rows.filter((b: any) => b.currentQty > 0);
      if (withStock.some((b: any) => isLotExpired(b.expDate)) || withStock.some((b: any) => b.status === 'EXPIRED')) {
        throw new Error(`Batch "${batchNumber}" of "${prodName}" has expired and cannot be sold.`);
      }
      const blocked = withStock.find((b: any) => b.status !== 'APPROVED');
      if (blocked) {
        throw new Error(`Batch "${batchNumber}" of "${prodName}" is ${String(blocked.status).replace('_', ' ')} and cannot be sold.`);
      }
      throw new Error(`Batch "${batchNumber}" of "${prodName}" has no stock left. Please select an available batch.`);
    }
    const available = sellable.reduce((s: number, b: any) => s + b.currentQty, 0);
    if (available + 0.0001 < requiredBaseQty) {
      throw new Error(`Insufficient stock in batch "${batchNumber}" of "${prodName}". Available: ${available} ${unitLabel}, Required: ${requiredBaseQty} ${unitLabel}.`);
    }
  }

  // Sellable batches for the Sale Invoice batch dropdown — resolved against
  // the same seller inventory scope createInvoice deducts from (HQ for a
  // Franchise-party sale, otherwise the invoicing branch), so the dropdown
  // offers exactly the lots the server will accept.
  static async getInvoiceBatchOptions(params: { productId: string; franchiseId: string | null; partyType?: string }) {
    let sellerFranchiseId = params.franchiseId;
    if (params.partyType === 'FRANCHISE' || !sellerFranchiseId) {
      const hqRow = await prisma.franchise.findFirst({ where: { isHQ: true } });
      if (hqRow) sellerFranchiseId = hqRow.id;
    }
    const scopeFranchiseId = sellerFranchiseId ? await FranchiseService.toInventoryScopeId(prisma, sellerFranchiseId) : null;
    const hq = await FranchiseService.getHqFranchiseOrNull();
    const isHqSeller = !scopeFranchiseId || (hq && hq.id === scopeFranchiseId);
    const scope = isHqSeller
      ? { OR: [{ franchiseId: null }, ...(hq ? [{ franchiseId: hq.id }] : [])] }
      : { franchiseId: scopeFranchiseId };

    const product = await prisma.product.findUnique({ where: { id: params.productId } })
      || await prisma.product.findFirst({ where: { sku: params.productId } });
    const invItem = product?.sku
      ? await prisma.inventoryItem.findFirst({ where: { sku: product.sku, ...scope } })
      : await prisma.inventoryItem.findFirst({ where: { id: params.productId, ...scope } });
    if (!invItem) return { batchTracked: false, batches: [] };

    // "Batch-tracked" = the item has lots with stock on record in any state.
    // Items whose stock isn't held in lots keep the existing no-batch flow.
    const trackedCount = await prisma.inventoryBatch.count({ where: { inventoryItemId: invItem.id, currentQty: { gt: 0 } } });
    const rows = await InventoryService.getSellableBatches(prisma, invItem.id);

    // One option per batch number (a lot can be split over several rows,
    // e.g. per warehouse) with its combined sellable quantity.
    const byNumber = new Map<string, { batchCode: string; quantity: number; expDate: Date | null; mfgDate: Date | null }>();
    for (const r of rows) {
      const existing = byNumber.get(r.batchNumber);
      if (existing) {
        existing.quantity += r.currentQty;
        if (r.expDate && (!existing.expDate || r.expDate < existing.expDate)) existing.expDate = r.expDate;
      } else {
        byNumber.set(r.batchNumber, { batchCode: r.batchNumber, quantity: r.currentQty, expDate: r.expDate, mfgDate: r.mfgDate });
      }
    }
    return {
      batchTracked: trackedCount > 0,
      unit: invItem.unit,
      batches: [...byNumber.values()].map(b => ({ id: b.batchCode, ...b })),
    };
  }

  static async createInvoice(data: {
    /** Past date of the invoice; the invoice, its ledger entry and receipt all carry it. */
    invoicedAt?: Date;
    /** Runs every check and total, then saves nothing. */
    dryRun?: boolean;
    deferFulfillment?: boolean;
    pendingAllocationConfirmed?: boolean;
    franchiseId: string;
    partyType?: string;
    partyId?: string;
    customerId?: string;
    items: {
      productId?: string;
      productName?: string;
      qty?: number;
      quantity?: number;
      unit?: string;
      rate?: number;
      price?: number;
      /** Refuse the line when the price master says otherwise. */
      expectedRate?: number;
      gst?: number;
      taxPercent?: number;
      discount?: number;
      discountPct?: number;
      discountAmount?: number;
      /** Online orders only: the GST inside the price paid. */
      taxAmount?: number;
      batchNumber?: string;
      // Finished-goods lot (Set Price) this line sells from; its price and
      // the exact lot deduction replace the master price / named batch.
      inventoryBatchId?: string | null;
      lotAllocations?: { lotId: string; quantity: number }[];
      warehouseId?: string;
    }[];
    receivedAmount?: number;
    paymentMode?: any;
    discountAmount?: number;
    deliveryCharge?: number;
    deliveryCharges?: number;
    sourceFranchiseOrderId?: string;
    sourceQuotationId?: string;
    sourceDeliveryChallanId?: string;
    /** Ships this online order: the customer already paid the store's prices, so those are billed, not the price master's. */
    onlineOrder?: { id: string; account: { id: string; franchiseId: string | null }; courierName?: string | null; trackingNumber?: string | null };
    roundOff?: number;
    roundOffEnabled?: boolean;
    stateOfSupply?: string;
    paymentType?: string;
    termsAndConditions?: string;
    description?: string;
    notes?: string;
    createdBy?: string;
    invoiceNumber?: string;
    /** One key per Save; repeating it returns the invoice already created. */
    idempotencyKey?: string;
    /** The signed-in user; trusted internal callers may leave it out. */
    actor?: ActingUser;
  }) {
    const submissionId = documentIdForSubmission('SALE_INVOICE', data.actor?.userId, data.idempotencyKey);
    const findSubmitted = async () => {
      const saved = submissionId ? await prisma.order.findUnique({ where: { id: submissionId }, include: { invoice: true } }) : null;
      if (!saved?.invoice) return null;
      const { invoice, ...order } = saved;
      return { ...invoice, fulfilmentStatus: order.inventory_deducted ? 'FULFILLED' : 'PENDING', order };
    };
    const submitted = await findSubmitted();
    if (submitted) return submitted;
    try {
      return await this.postInvoice(data, submissionId);
    } catch (error) {
      if (error instanceof DryRunResult) return error.invoice;
      // A parallel copy of this same Save may have won; return its invoice.
      const winner = await findSubmitted();
      if (winner) return winner;
      throw error;
    }
  }

  private static async postInvoice(data: Parameters<typeof FinanceService.createInvoice>[0], submissionId?: string) {
    // Order.franchiseId is a required FK — without this check, a caller with
    // no franchise context (e.g. SUPER_ADMIN with no branch selected) hit a
    // raw Prisma "Argument `franchise` is missing" error instead of a clear,
    // actionable message.
    if (!data.franchiseId) {
      throw new Error('A branch/franchise must be selected to create this invoice.');
    }

    return prisma.$transaction(async (tx) => {
      const deferred = data.deferFulfillment === true && !data.sourceDeliveryChallanId;
      if (deferred && (!Array.isArray(data.items) || !data.items.length || data.items.some(item => !Number.isFinite(Number(item.qty ?? item.quantity)) || Number(item.qty ?? item.quantity) <= 0))) throw new Error('Invoice items require positive, finite quantities.');

      // Only HQ sells to franchises: a branch user naming a franchise party or
      // order would otherwise post an invoice against HQ's stock.
      const branchActor = data.actor && !isSuperAdmin(data.actor) ? data.actor : null;
      if (branchActor && (data.partyType === 'FRANCHISE' || data.sourceFranchiseOrderId)) {
        throw new AppError('Only HQ can create invoices for franchises.', 403);
      }

      // Source documents are locked and checked before anything is posted, so
      // two conversions of one source run one after the other and the second
      // sees the first one's result.
      let sourceFranchiseOrder: FranchiseOrder | null = null;
      if (data.sourceFranchiseOrderId) {
        await tx.$queryRaw`SELECT id FROM "FranchiseOrder" WHERE id = ${data.sourceFranchiseOrderId} FOR UPDATE`;
        sourceFranchiseOrder = await tx.franchiseOrder.findUnique({ where: { id: data.sourceFranchiseOrderId } });
        if (!sourceFranchiseOrder) throw new AppError('Source franchise order not found.', 404);
        if (sourceFranchiseOrder.status === 'CANCELLED') throw new AppError('A cancelled franchise order cannot be invoiced.', 409);
        if (data.partyId && data.partyId !== sourceFranchiseOrder.franchiseId) throw new AppError('The invoice party does not match the franchise on this order.', 400);
        const invoiced = await tx.order.findFirst({
          where: { sourceQuotationId: sourceFranchiseOrder.id, status: { not: 'CANCELLED' }, invoice: { status: { not: 'CANCELLED' } } },
          select: { invoiceNum: true }
        });
        if (invoiced) throw new AppError(`Franchise order ${sourceFranchiseOrder.orderNumber} already has invoice ${invoiced.invoiceNum}. Cancel that invoice before creating another.`, 409);
      }

      const online = data.onlineOrder ? await takeOnlineOrderForBilling(tx, data.onlineOrder.id) : null;

      let sourceChallan: any = null;
      if (data.sourceDeliveryChallanId) {
        await tx.$queryRaw`SELECT id FROM "DeliveryChallan" WHERE id = ${data.sourceDeliveryChallanId} FOR UPDATE`;
        sourceChallan = await tx.deliveryChallan.findUnique({
          where: { id: data.sourceDeliveryChallanId }
        });
        if (!sourceChallan) {
          throw new Error('Source delivery challan not found.');
        }
        if (branchActor) await assertCanActOnFranchise(branchActor, sourceChallan.sourceFranchiseId, 'delivery challan', tx);
        if (sourceChallan.sourceInvoiceId) throw new Error('This challan already fulfils an invoice. Open its source invoice instead.');
        if (sourceChallan.status === 'CONVERTED') {
          throw new Error('This delivery challan has already been converted to a sale.');
        }
        const currentDcStatus = sourceChallan.status === 'OPEN' ? 'IN_TRANSIT' : sourceChallan.status;
        if (currentDcStatus !== 'CLOSED') {
          throw new Error('Only delivered challans can be converted to sale (current status: ' + sourceChallan.status + ').');
        }
      }

      let subTotal = 0;
      let totalDiscount = data.discountAmount || 0;
      let totalTax = 0;

      const orderItemsData: {
        id: string;
        productId: string;
        quantity: number;
        unit: string;
        price: number;
        discountPct: number;
        taxAmount: number;
        totalAmount: number;
        batchNumber: string | null;
        inventoryBatchId: string | null;
        lotNumber: string | null;
        totalCost?: number;
      }[] = [];

      // Trust boundary: this was the least-guarded financially-significant
      // endpoint in the system — it accepted item.rate/gst verbatim from
      // the request body with zero lookup of InventoryItem/Product master
      // data. For every line with a resolvable product, re-derive the
      // authoritative channel price and GST rate here, mirroring
      // POSService.checkout's price/tax resolution. A line with no
      // resolvable product (a hand-typed custom line) keeps whatever the
      // client sent, since there's nothing authoritative to check it
      // against. Discount is left as the pre-existing, legitimate
      // manual/negotiated value — this chain has never had a separate
      // InventoryItem-configured "Customer Retail Discount" wired in, and
      // this fix does not introduce one.
      // Customer tenancy validation
      const effectiveCustomerId = data.partyType === 'CUSTOMER' ? (data.customerId || data.partyId) : data.customerId;
      if (effectiveCustomerId) {
        const customer = await tx.customer.findUnique({ where: { id: effectiveCustomerId } });
        if (!customer) {
          throw new Error('Selected customer not found.');
        }
        const hq = await FranchiseService.getHqFranchiseOrNull();
        const isHqInvoice = !data.franchiseId || (hq && hq.id === data.franchiseId);
        if (isHqInvoice) {
          if (customer.franchiseId && hq && customer.franchiseId !== hq.id) {
            throw new Error(`Customer "${customer.name}" belongs to a branch franchise and cannot be invoiced from HQ.`);
          }
        } else {
          if (customer.franchiseId !== data.franchiseId) {
            throw new Error(`Customer "${customer.name}" does not belong to this franchise branch.`);
          }
        }
      }

      let sellerFranchiseId = sourceChallan?.sourceFranchiseId || data.franchiseId;
      if (!sourceChallan && (data.partyType === 'FRANCHISE' || data.sourceFranchiseOrderId)) {
        const hqRow = await tx.franchise.findFirst({ where: { isHQ: true } });
        if (hqRow) {
          sellerFranchiseId = hqRow.id;
        }
      }
      const scopeFranchiseId = await FranchiseService.toInventoryScopeId(tx, sellerFranchiseId);
      const hq = await FranchiseService.getHqFranchiseOrNull(tx);
      const isHqSeller = !scopeFranchiseId || (hq && hq.id === scopeFranchiseId);
      const sellerInventoryScope = isHqSeller
        ? { OR: [{ franchiseId: null }, ...(hq ? [{ franchiseId: hq.id }] : [])] }
        : { franchiseId: scopeFranchiseId };
      const resolvedInvoicePartyType: 'CUSTOMER' | 'DEALER' | 'FRANCHISE' =
        data.partyType === 'DEALER' ? 'DEALER' : data.partyType === 'FRANCHISE' ? 'FRANCHISE' : 'CUSTOMER';
      const priceChannel = await resolvePartyChannel(tx, resolvedInvoicePartyType,
        resolvedInvoicePartyType === 'CUSTOMER' ? data.customerId || data.partyId : data.partyId || sourceFranchiseOrder?.franchiseId);

      // A franchise order's goods leave HQ when the order is dispatched. Its
      // invoice records the sale only, and never issues stock a second time.
      if (sourceFranchiseOrder) {
        if (sourceFranchiseOrder.status === 'DISPATCHED' || sourceFranchiseOrder.status === 'DELIVERED') {
          data = { ...data, items: data.items.map(line => ({ ...line, lotAllocations: undefined, inventoryBatchId: undefined })) };
        } else {
          await freeOrderStockForBilling(tx, sourceFranchiseOrder);
        }
      }
      // A delivered challan's goods leave stock when it is billed, unless the
      // challan already took them out itself.
      const challanIssued = !!sourceChallan && (await challanIssueRefs(tx, sourceChallan)).length > 0;
      const noStockIssue = deferred || challanIssued || !!sourceFranchiseOrder;
      if (sourceChallan) await assertChallanQuantities(tx, sourceChallan.id, data.items);

      if (deferred || (!challanIssued && data.items.some(line => line.lotAllocations !== undefined))) data = { ...data, items: await InvoiceFulfilmentService.prepareInvoiceItems(tx, data.items, sellerFranchiseId, data.pendingAllocationConfirmed === true) };
      // 1. Validate real available stock for all items before invoice creation
      const itemsToDeduct: Array<{
        inventoryItem: any;
        requiredBaseQty: number;
        orderItemQty: number;
        unitId?: string;
        product: any;
        batchNumber?: string;
        inventoryBatchId?: string;
        lotNumber?: string;
        lineIdx: number;
      }> = [];
      // Base qty already claimed per "inventoryItemId|batchNumber", so two
      // lines drawing on the same lot are checked against its combined stock.
      const batchClaims = new Map<string, number>();

      // Lines naming a finished-goods lot: resolved once (belongs to the
      // product, held by the seller, sellable, priced), indexed by line.
      const lotLines = new Map<number, Awaited<ReturnType<typeof LotPricingService.resolveSaleLot>>>();
      const lotClaims = new Map<string, { qty: number; label: string }>();
      for (const [idx, item] of data.items.entries()) {
        const lotId = (item.inventoryBatchId || '').trim();
        if (!lotId || Number(item.qty ?? item.quantity ?? 0) <= 0) continue;
        const lot = await LotPricingService.resolveSaleLot(tx, { productId: item.productId, productName: item.productName, inventoryBatchId: lotId, unit: item.unit }, { franchiseId: sellerFranchiseId, referenceOnly: noStockIssue });
        lotLines.set(idx, lot);
        const prior = lotClaims.get(lotId);
        lotClaims.set(lotId, { qty: (prior?.qty || 0) + Number(item.qty ?? item.quantity ?? 0) * lot.factor, label: lot.lotNumber });
      }
      if (!noStockIssue && lotClaims.size) await LotPricingService.assertLotStock(tx, lotClaims);

      for (const [lineIdx, checkItem] of (noStockIssue ? [] : data.items).entries()) {
        const checkQty = Number(checkItem.qty ?? checkItem.quantity ?? 0);
        if (checkQty <= 0) continue;
        const lotLine = lotLines.get(lineIdx);
        // A lot line is checked and deducted by its lot (above / below),
        // not by a free-typed batch number.
        const checkBatch = lotLine ? '' : (checkItem.batchNumber || '').trim();

        // A batch can only be validated against a real inventory item — a
        // free-text line has nothing to check it against, so it can't carry one.
        if (!checkItem.productId && checkBatch) {
          throw new Error(`Invalid batch number "${checkBatch}" on "${checkItem.productName || 'custom item'}". Please select an available batch from inventory for the selected product.`);
        }

        if (checkItem.productId) {
          let prod = await tx.product.findUnique({ where: { id: checkItem.productId } });
          if (!prod) {
            prod = await tx.product.findFirst({ where: { sku: checkItem.productId } });
          }
          if (!prod && (checkItem as any).sku) {
            prod = await tx.product.findFirst({ where: { sku: (checkItem as any).sku } });
          }
          let invItem: any = null;
          const targetSku = prod?.sku || (checkItem as any).sku;
          if (targetSku) {
            invItem = await tx.inventoryItem.findFirst({
              where: {
                sku: targetSku,
                ...sellerInventoryScope
              },
              include: { baseUnit: true }
            });
          } else if (checkItem.productId) {
            invItem = await tx.inventoryItem.findFirst({
              where: {
                id: checkItem.productId,
                ...sellerInventoryScope
              },
              include: { baseUnit: true }
            });
          }

          const baseCurrentStock = invItem?.currentStock ?? 0;
          let reservedQty = 0;
          let blockedQty = 0;

          if (invItem) {
            // Deduct active franchise order reservations
            const activeReservationSum = await tx.inventoryReservationAllocation.aggregate({
              where: {
                inventoryItemId: invItem.id,
                reservation: { status: 'ACTIVE' }
              },
              _sum: {
                reservedQty: true,
                consumedQty: true,
                releasedQty: true
              }
            });
            reservedQty = Math.max(0,
              (activeReservationSum._sum.reservedQty || 0) -
              (activeReservationSum._sum.consumedQty || 0) -
              (activeReservationSum._sum.releasedQty || 0)
            );

            // Deduct non-sellable (blocked, returned, rejected, hold, expired) batch stock
            const quarantinedBatchSum = await tx.inventoryBatch.aggregate({
              where: {
                inventoryItemId: invItem.id,
                currentQty: { gt: 0 },
                status: { in: ['BLOCKED', 'RETURNED', 'REJECTED', 'QC_HOLD', 'EXPIRED'] }
              },
              _sum: { currentQty: true }
            });
            blockedQty = quarantinedBatchSum._sum.currentQty || 0;
          }

          const availableStock = Math.max(0, baseCurrentStock - reservedQty - blockedQty);
          let requiredBaseQty = checkQty;
          let unitLabel = checkItem.unit || 'Units';
          let conversionResult: { requiredBaseQty: number; unitId?: string } = { requiredBaseQty: checkQty, unitId: undefined };

          if (invItem) {
            conversionResult = await InventoryService.convertUnitToBase(invItem.id, checkItem.unit || 'NONE', checkQty, tx);
            requiredBaseQty = conversionResult.requiredBaseQty;
            unitLabel = (invItem.baseUnit as any)?.shortName || (invItem.baseUnit as any)?.name || invItem.unit || 'Units';
          }

          if (availableStock < requiredBaseQty) {
            const prodName = prod?.name || checkItem.productName || invItem?.name || 'Item';
            const prodSku = targetSku || 'N/A';
            throw new Error(
              `Insufficient stock for "${prodName}" (SKU: ${prodSku}). Available: ${availableStock} ${unitLabel}, Required: ${requiredBaseQty} ${unitLabel}. Invoice creation blocked.`
            );
          }

          if (checkBatch) {
            const prodName = prod?.name || checkItem.productName || invItem?.name || 'Item';
            if (!invItem) {
              throw new Error(`Invalid batch number "${checkBatch}" for "${prodName}". Please select an available batch from inventory for the selected product.`);
            }
            const claimKey = `${invItem.id}|${checkBatch}`;
            const alreadyClaimed = batchClaims.get(claimKey) || 0;
            await this.assertSellableBatch(tx, invItem, prodName, checkBatch, alreadyClaimed + requiredBaseQty, unitLabel);
            batchClaims.set(claimKey, alreadyClaimed + requiredBaseQty);
          }

          if (invItem) {
            itemsToDeduct.push({
              inventoryItem: invItem,
              requiredBaseQty,
              orderItemQty: checkQty,
              unitId: conversionResult.unitId,
              product: prod || { name: invItem.name, sku: invItem.sku },
              batchNumber: checkBatch || undefined,
              inventoryBatchId: lotLine?.lotId,
              lotNumber: lotLine?.lotNumber,
              lineIdx,
            });
            if (lotLine && lotLine.inventoryItemId !== invItem.id) {
              throw new Error(`Lot ${lotLine.lotNumber} is not held in the seller's stock of "${prod?.name || invItem.name}".`);
            }
          }
        }
      }

      for (const [lineIdx, item] of data.items.entries()) {
        const lotLine = lotLines.get(lineIdx);
        const qty = Number(item.qty ?? item.quantity ?? 0);
        let rate = Number(item.rate ?? item.price ?? 0);
        let gst = Number(item.gst ?? item.taxPercent ?? 0);
        // "Customer Retail Discount" default — CUSTOMER channel only, and
        // only used below if the client sent no explicit discount at all.
        let autoDiscountType = 'PERCENT';
        let autoDiscountValue = 0;
        let lineProductId = '';

        if (!item.productId) throw new AppError(`Select a product for "${item.productName || 'the invoice line'}". An invoice line must be a product from the list.`, 400);
        if (item.productId) {
          let product = await tx.product.findUnique({ where: { id: item.productId } });
          if (!product) {
            product = await tx.product.findFirst({ where: { sku: item.productId } });
          }
          if (!product && (item as any).sku) {
            product = await tx.product.findFirst({ where: { sku: (item as any).sku } });
          }
          let inv: any = null;
          const targetSku = product?.sku || (item as any).sku;
          if (targetSku) {
            inv = await tx.inventoryItem.findFirst({
              where: {
                sku: targetSku,
                ...sellerInventoryScope
              },
              include: { baseUnit: true }
            });
          } else {
            // Some callers reference an InventoryItem.id directly rather
            // than a Product.id (e.g. picked from the raw InventoryItem
            // catalog) — resolve that identity too.
            inv = await tx.inventoryItem.findUnique({ where: { id: item.productId } });
          }
          if (!product && !inv) {
            // A productId was supplied but resolves to nothing — accepting
            // the client-submitted rate here would silently reopen the
            // exact trust hole this resolver exists to close (a real
            // Dealer price of ₹40 with a resolution failure otherwise
            // accepting a submitted ₹1). Reject instead of guessing.
            throw new Error(`Cannot price line item "${item.productName || item.productId}" — productId "${item.productId}" does not match any known Product or InventoryItem. Remove the reference to use a free-text price, or fix the id.`);
          }
          // The line is stored against the product, whichever id the caller sent.
          if (!product && inv?.sku) product = await tx.product.findFirst({ where: { sku: inv.sku } });
          if (!product) throw new AppError(`"${item.productName || inv?.name}" is a stock item without a product. Create the product first, then bill it.`, 400);
          lineProductId = product.id;
          const prices = targetSku ? await resolveSkuPriceMaster(tx, targetSku) || inv : inv;
          rate = resolveSellingPrice(priceChannel, prices, product) ?? 0;
          gst = inv?.gstRate ?? product?.taxPercent ?? 0;
          // A chosen lot only fixes which stock (and cost) the line draws
          // from; the price is the product's channel price either way.
          if (lotLine) gst = lotLine.taxPercent;
          if (online) { rate = Number(item.rate); gst = Number(item.gst); }
          else {
            assertChannelPrice(priceChannel, rate, product.name);
            assertBillablePrice(product, rate);
          }
          if (item.expectedRate !== undefined && Math.abs(item.expectedRate - rate) > 0.01) {
            throw new AppError(`Price of "${product.name}" (${product.sku}) is ₹${item.expectedRate} in the file but ₹${rate} in Set Price.`, 400);
          }
          if (priceChannel === 'CUSTOMER') {
            autoDiscountType = inv?.discountType || product?.discountType || 'PERCENT';
            autoDiscountValue = Number(inv?.discountValue ?? product?.discountValue ?? 0);
          }
        }

        // A negotiated discount is legitimate but can never exceed the
        // line/document it's discounting, and never be negative — that's
        // what keeps this a "manual discount" rather than a way to
        // fabricate a negative or inflated invoice total.
        const hasExplicitDiscount = item.discountAmount !== undefined || item.discount !== undefined || item.discountPct !== undefined;
        let discountPct = Number(item.discount ?? item.discountPct ?? 0);
        discountPct = Math.max(0, Math.min(discountPct, 100));

        const itemSubtotal = qty * rate;
        let itemDiscount: number;
        if (item.discountAmount !== undefined) {
          itemDiscount = Number(item.discountAmount);
        } else if (hasExplicitDiscount) {
          itemDiscount = itemSubtotal * discountPct / 100;
        } else if (autoDiscountValue > 0) {
          // No explicit discount sent at all — fall back to the Item
          // Master's Customer Retail Discount (already gated to CUSTOMER
          // above; stays 0 for Dealer/Franchise).
          itemDiscount = autoDiscountType === 'FLAT'
            ? autoDiscountValue * qty
            : itemSubtotal * autoDiscountValue / 100;
        } else {
          itemDiscount = 0;
        }
        // To the paisa, as the invoice screen shows it.
        itemDiscount = Math.round(Math.max(0, Math.min(itemDiscount, itemSubtotal)) * 100) / 100;
        // Reflect whatever discount actually got applied (including the
        // Customer Retail Discount auto-fill above) in the stored percent,
        // not just an explicitly-submitted one — keeps OrderItem.discountPct
        // consistent with the dollar amount for record-keeping.
        discountPct = itemSubtotal > 0 ? (itemDiscount / itemSubtotal) * 100 : 0;
        const itemTaxableAmount = Math.max(0, itemSubtotal - itemDiscount);
        const itemTax = online && item.taxAmount !== undefined ? item.taxAmount : Math.round(itemTaxableAmount * gst) / 100;

        subTotal += itemSubtotal;
        if (!data.discountAmount) {
          totalDiscount += itemDiscount;
        }
        totalTax += itemTax;

        orderItemsData.push({
          id: randomUUID(),
          productId: lineProductId,
          quantity: qty,
          unit: item.unit || 'NONE',
          price: rate,
          discountPct: discountPct,
          taxAmount: itemTax,
          totalAmount: itemTaxableAmount + itemTax,
          batchNumber: lotLine ? lotLine.batchNumber : ((item.batchNumber || '').trim() || null),
          inventoryBatchId: lotLine?.lotId ?? null,
          lotNumber: lotLine?.lotNumber ?? null,
          ...(deferred ? { totalCost: 0 } : {}),
        });
      }

      const deliveryCharge = Number(data.deliveryCharge ?? data.deliveryCharges ?? 0);
      // Bound the aggregate discount (whether an explicit data.discountAmount
      // or the summed item discounts above) to what's actually on the bill,
      // and floor the final total at zero — the same clamp POSService.checkout
      // applies to its manualDiscount, closing the equivalent hole here.
      totalDiscount = Math.max(0, Math.min(totalDiscount, subTotal + totalTax));
      const totalAmount = Math.max(0, subTotal + totalTax - totalDiscount + deliveryCharge);
      const year = (data.invoicedAt ?? new Date()).getFullYear();
      // Atomic sequence (same NumberSequence pattern as payment/GRN numbers)
      // instead of COUNT()-based generation, which two invoices saved in the
      // same window could both read before either commits and land on the
      // identical number — Order.invoiceNum is DB-unique, so that used to
      // fail the second save outright rather than silently duplicate it.
      // The invoice screen sends the typed number as `invoiceNum`. It uses up no
      // number of the series, which must stay without gaps.
      const typedNumber = String(data.invoiceNumber || (data as any).invoiceNum || '').trim();
      const seq = typedNumber ? 0 : await this.nextPaymentSequence(tx, `INV_${year}`);
      if (typedNumber && await tx.order.findUnique({ where: { invoiceNum: typedNumber }, select: { id: true } })) {
        throw new AppError(`Invoice number ${typedNumber} is already used. Enter another number or leave it empty.`, 409);
      }
      const invoiceNum = typedNumber || `INV-${year}-${seq.toString().padStart(4, '0')}`;

      // Round-off is derived here, once, from the server-computed total — the
      // client only says whether it's on (roundOffEnabled). Previously the
      // Sale Invoice form never sent it, so roundOff was always stored as 0
      // and the saved/listed total was the pre-round-off amount. A legacy
      // caller sending a numeric roundOff is honoured only as "on/off": the
      // amount itself is never trusted, and is at most ±0.50 by construction.
      const roundOffEnabled = data.roundOffEnabled !== undefined
        ? Boolean(data.roundOffEnabled)
        : Number(data.roundOff || 0) !== 0;
      const preRoundTotal = Math.round(totalAmount * 100) / 100;
      const finalAmount = roundOffEnabled ? Math.round(preRoundTotal) : preRoundTotal;
      const roundOff = Math.round((finalAmount - preRoundTotal) * 100) / 100;

      // Payment status is judged against the final payable (after round-off).
      const received = Number(data.receivedAmount ?? 0);
      if (!Number.isFinite(received) || received < 0 || received > finalAmount + 0.01) {
        throw new AppError(`Received amount must be between 0 and the invoice total (₹${finalAmount.toFixed(2)}).`, 400);
      }
      let paymentStatus = 'UNPAID';
      if (received >= finalAmount - 0.01) {
        paymentStatus = 'PAID';
      } else if (received > 0) {
        paymentStatus = 'PARTIAL';
      }

      let resolvedCustomerName = (data as any).customerName || null;
      if (!resolvedCustomerName && data.partyType === 'FRANCHISE' && data.partyId) {
        const fr = await tx.franchise.findUnique({ where: { id: data.partyId } });
        if (fr) resolvedCustomerName = fr.name;
      } else if (!resolvedCustomerName && data.partyType === 'CUSTOMER' && data.customerId) {
        const cust = await tx.customer.findUnique({ where: { id: data.customerId } });
        if (cust) resolvedCustomerName = cust.name;
      }

      // SELLER franchise is resolved as sellerFranchiseId above.

      const supplyParty = { partyType: data.partyType, partyId: data.partyId, customerId: data.customerId };
      // A paid website order ships even if its address has no readable state.
      const placeOfSupply = online
        ? await resolvePlaceOfSupply(tx, data.stateOfSupply, supplyParty)
        : await requirePlaceOfSupply(tx, data.stateOfSupply, supplyParty);

      const order = await tx.order.create({
        data: {
          ...(submissionId ? { id: submissionId } : {}),
          ...(data.invoicedAt ? { createdAt: data.invoicedAt } : {}),
          invoiceNum,
          sourceQuotationId: data.sourceFranchiseOrderId || (data as any).sourceQuotationId || null,
          partyType: (data.partyType || 'CUSTOMER') as any,
          partyId: data.partyId || (data.partyType === 'CUSTOMER' ? data.customerId : null),
          customerId: data.partyType === 'CUSTOMER' ? (data.customerId || data.partyId) : null,
          customerName: resolvedCustomerName,
          franchiseId: sellerFranchiseId,
          orderType: online ? 'ONLINE' : 'DINE_IN',
          status: 'COMPLETED',
          subTotal,
          taxAmount: totalTax,
          discountAmount: totalDiscount,
          totalAmount: finalAmount,
          paymentStatus,
          paymentType: data.paymentType || 'CASH',
          stateOfSupply: placeOfSupply,
          inventory_deducted: Boolean(data.sourceDeliveryChallanId),
          orderItems: {
            create: orderItemsData
          }
        }
      });

      const invoice = await tx.invoice.create({
        data: {
          orderId: order.id,
          ...(data.invoicedAt ? { createdAt: data.invoicedAt } : {}),
          totalAmount: subTotal - totalDiscount,
          taxAmount: totalTax,
          finalAmount,
          roundOff,
          status: paymentStatus === 'PAID' ? 'PAID' : 'PENDING',
          termsAndConditions: data.termsAndConditions || null,
          description: data.description || null,
          notes: data.notes || null,
        }
      });

      if (data.invoicedAt) {
        await writeAuditLog(tx, {
          module: 'FINANCE', action: 'INVOICE_BACKDATED', recordId: invoice.id,
          newValue: { invoiceNum, finalAmount, invoiceDate: data.invoicedAt.toISOString() },
          actor: data.actor ? { userId: data.actor.userId, role: data.actor.role, franchiseId: data.actor.franchiseId ?? null } : { label: data.createdBy || null },
        });
      }

      if (online) {
        await tx.onlineOrder.update({
          where: { id: online.id },
          data: { status: 'SHIPPED', shippedAt: new Date(), erpOrderId: order.id, courierName: data.onlineOrder!.courierName ?? null, trackingNumber: data.onlineOrder!.trackingNumber ?? null },
        });
        await writeAuditLog(tx, {
          module: 'ONLINE_ORDER', action: 'SHIPPED', recordId: online.id, newValue: { orderNumber: online.orderNumber, invoiceNum },
          actor: data.actor ? { userId: data.actor.userId, role: data.actor.role, franchiseId: data.actor.franchiseId ?? null } : null,
        });
      }

      if (sourceChallan) {
        await tx.deliveryChallan.update({
          where: { id: sourceChallan.id },
          data: {
            status: 'CONVERTED',
            convertedOrderId: order.id,
            convertedInvoiceId: invoice.id
          }
        });
      }

      // If created from a Franchise Order, update the related FranchiseOrder with the final approved amount
      if (sourceFranchiseOrder) {
        const fOrder = sourceFranchiseOrder;
        const oldTotal = fOrder.totalAmount;
        const newTotal = finalAmount;
        const difference = newTotal - oldTotal;

        const statusToSet = fOrder.status === 'PENDING' ? 'APPROVED' : fOrder.status;
        const quantityChanges = await matchOrderToInvoice(tx, fOrder, hq?.id, orderItemsData);
        if (quantityChanges?.length) {
          await writeAuditLog(tx, {
            module: 'FRANCHISE_ORDER',
            action: 'QUANTITIES_BILLED',
            recordId: fOrder.id,
            newValue: { orderNumber: fOrder.orderNumber, invoiceNum, changes: quantityChanges },
            actor: data.actor ? { userId: data.actor.userId, role: data.actor.role, franchiseId: data.actor.franchiseId ?? null } : null
          });
        }

        await tx.franchiseOrder.update({
          where: { id: data.sourceFranchiseOrderId },
          data: {
            status: statusToSet,
            subtotal: subTotal - totalDiscount,
            taxAmount: totalTax,
            deliveryCharges: deliveryCharge,
            totalAmount: newTotal,
          }
        });

        await postFranchiseLedger(tx, {
          franchiseId: fOrder.franchiseId, change: difference, referenceType: FranchiseLedgerRefType.ORDER, referenceId: fOrder.orderNumber,
          note: `Invoice ${invoiceNum} adjustment (Delivery: ₹${deliveryCharge}, Tax: ₹${totalTax.toFixed(2)})`,
        });
        // What the branch already paid on the order counts on this invoice too.
        await syncFranchiseOrderPaid(tx, fOrder.id);

        try {
          SocketService.notify('franchise-order-updated', fOrder.franchiseId, {
            id: fOrder.id,
            orderNumber: fOrder.orderNumber,
            franchiseId: fOrder.franchiseId,
            status: 'APPROVED',
            totalAmount: newTotal,
          });
        } catch (err) {
          console.error('[Socket] Failed to emit franchise-order-updated', err);
        }
      }

      // "Collect payment now" at invoice-creation time is routed through the
      // same central FinanceService.createPayment() mechanism the standalone
      // Record Payment flow (payment-in) already uses correctly, instead of
      // a bespoke inline Payment-create + Account.balance increment. This
      // was previously duplicated here and — critically — always wrote
      // status: 'PAID' and moved real money even when `received` only
      // partially covered the invoice, bypassing createPayment's overpayment
      // guard and its single source of truth for recomputing Invoice/Order
      // status from the real summed Payment rows. When received is 0 (the
      // honest default for a draft/credit invoice), nothing is created here
      // at all — no Payment row, no balance movement.
      if (received > 0) {
        const paymentMode = data.paymentMode || 'CASH';
        const accountTypeMap: Record<string, string> = {
          'CASH': 'CASH',
          'UPI': 'UPI',
          'CARD': 'BANK',
          'BANK_TRANSFER': 'BANK'
        };
        const targetType = accountTypeMap[paymentMode] || 'CASH';
        const isNonCustomerParty = !!data.partyType && data.partyType !== 'CUSTOMER';

        await this.createPayment({
          tx,
          amount: received,
          flow: 'IN',
          status: 'PAID',
          sourceAccount: data.onlineOrder?.account.id || targetType,
          ...(data.onlineOrder ? { [VERIFIED_ONLINE]: true } : {}),
          method: paymentMode,
          franchiseId: data.onlineOrder ? data.onlineOrder.account.franchiseId : data.franchiseId,
          ...(online?.paymentRef ? { reference: online.paymentRef } : {}),
          invoiceId: invoice.id,
          orderId: order.id,
          entityType: isNonCustomerParty ? data.partyType : 'CUSTOMER',
          entityId: isNonCustomerParty ? data.partyId : data.customerId,
          type: 'INVOICE_LINKED',
          // PaymentSourceModule has no 'INVOICE' value — 'POS' is what the
          // previous inline Payment.create used here too, and getPayments'
          // party-name resolution (sourceModule === 'POS' && order.customerName)
          // and the Cash Flow report both key off it, so keeping it avoids
          // silently reclassifying every "collect payment now" Tax Invoice
          // payment out of the bucket both already handle correctly.
          sourceModule: 'POS',
          linkedDocType: 'INVOICE',
          linkedDocId: invoice.id,
          createdAt: data.invoicedAt,
          createdBy: data.createdBy || 'SYSTEM'
        });
      }

      if (data.customerId) {
        const resolveLedgerPaymentMode = (mode?: string): PaymentMode => {
          if (!mode || mode === 'CREDIT') return PaymentMode.CASH;
          if (mode === 'BANK') return PaymentMode.BANK_TRANSFER;
          if (Object.values(PaymentMode).includes(mode as PaymentMode)) {
            return mode as PaymentMode;
          }
          return PaymentMode.CASH;
        };

        const ledgerPaymentMode = resolveLedgerPaymentMode(data.paymentMode);

        await tx.customerLedger.create({
          data: {
            customerId: data.customerId,
            type: 'DEBIT',
            // The final payable (incl. round-off) — same figure as
            // Invoice.finalAmount / Order.totalAmount, so the ledger and
            // the invoice balance agree.
            amount: finalAmount,
            paymentMode: ledgerPaymentMode,
            referenceType: 'SALE',
            referenceId: order.id,
            note: `Tax Invoice Created — Invoice #${invoiceNum}`,
            ...(data.invoicedAt ? { createdAt: data.invoicedAt } : {})
          }
        });

        // The receipt's own CREDIT was posted by createPayment above.
      }

      // Automatically deduct inventory based on the items sold
      // A line with a selected batch is deducted from that exact lot (re-checked
      // under row lock); lines without one keep the existing FIFO depletion.
      for (const ded of itemsToDeduct) {
        const precalculatedFifo = ded.inventoryBatchId
          ? await InventoryService.depleteLot(tx, ded.inventoryItem.id, ded.inventoryBatchId, ded.requiredBaseQty)
          : ded.batchNumber
            ? await InventoryService.depleteNamedBatch(tx, ded.inventoryItem.id, ded.batchNumber, ded.requiredBaseQty)
            : undefined;
        const { fifo } = await InventoryService.recordMovement(tx, {
          itemId: ded.inventoryItem.id,
          type: 'SALES_OUT',
          quantity: -ded.orderItemQty,
          baseQty: -ded.requiredBaseQty,
          transactionUnit: ded.unitId,
          referenceType: 'ORDER',
          referenceId: order.id,
          note: `Sale auto-deduction for Invoice ${invoiceNum} (Product: ${ded.product.name}${ded.lotNumber ? `, Lot: ${ded.lotNumber}` : ded.batchNumber ? `, Batch: ${ded.batchNumber}` : ''})`,
          precalculatedFifo
        });
        // What these goods cost us, fixed on the day of sale (as POS does).
        const untracked = Math.max(0, ded.requiredBaseQty - (fifo?.consumedFromBatches || 0));
        const totalCost = (fifo?.totalCost || 0) + untracked * (ded.inventoryItem.costPrice || 0);
        await tx.orderItem.update({ where: { id: orderItemsData[ded.lineIdx].id }, data: { totalCost, unitCost: totalCost / ded.orderItemQty } });
      }
      // Goods that had already left on the challan or the franchise order keep the cost they left at.
      if (!deferred && noStockIssue) {
        const refs = sourceChallan ? await challanIssueRefs(tx, sourceChallan) : [{ referenceType: 'FRANCHISE_ORDER', referenceId: sourceFranchiseOrder!.id }];
        await setCostFromIssue(tx, orderItemsData, refs);
      }

      await tx.order.update({
        where: { id: order.id },
        data: { inventory_deducted: !deferred }
      });

      // Thrown inside the transaction, so everything above is undone.
      if (data.dryRun) throw new DryRunResult({ ...invoice, order });

      return {
        ...invoice,
        fulfilmentStatus: deferred ? 'PENDING' : 'FULFILLED',
        order
      };
    });
  }

  static async getSalesReportDetails(filters: {
    franchiseId?: string;
    startDate?: Date;
    endDate?: Date;
    customerId?: string;
    paymentStatus?: string;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, Number(filters.page) || 1);
    const limit = Math.max(1, Math.min(1000, Number(filters.limit) || 50));
    const skip = (page - 1) * limit;

    const { start, end } = parseInclusiveDates(filters.startDate, filters.endDate);
    const dateQuery = {
      ...(start ? { gte: start } : {}),
      ...(end ? { lte: end } : {})
    };

    const whereClause: any = {
      ...(filters.franchiseId ? { franchiseId: filters.franchiseId } : {}),
      ...((start || end) ? { createdAt: dateQuery } : {}),
      ...(filters.customerId ? { customerId: filters.customerId } : {}),
      ...(filters.paymentStatus ? { paymentStatus: filters.paymentStatus as any } : {})
    };

    const [totalCount, sales] = await Promise.all([
      prisma.order.count({ where: whereClause }),
      prisma.order.findMany({
        where: whereClause,
        include: {
          customer: true,
          payments: true,
          // A multi-invoice receipt's share of this order isn't in
          // `payments` (that Payment's orderId is null) — it's here, on the
          // Invoice this order owns. See sumOrderPaidWithAllocations.
          invoice: { select: { allocations: { select: { amount: true, payment: { select: { status: true, isCancelled: true } } } } } },
          orderItems: {
            include: {
              product: true
            }
          }
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit
      })
    ]);

    const data = sales.map(order => {
      // Matches this site's pre-existing (unfiltered) summation exactly —
      // only the missing allocation term is added, nothing else changes.
      const paidAmount = order.paymentStatus === 'PAID'
        ? order.totalAmount
        : this.sumOrderPaidWithAllocations(order.payments, order.invoice?.allocations, () => true);
      return {
        id: order.id,
        createdAt: order.createdAt,
        invoiceNumber: order.invoiceNum,
        customerName: order.customer?.name || '—',
        orderType: order.orderType,
        paymentType: order.paymentType,
        total: order.totalAmount,
        paidAmount,
        balance: Math.max(0, order.totalAmount - paidAmount),
        items: order.orderItems.map(item => ({
          productId: item.productId,
          productName: item.product?.name || 'Unknown Product',
          qty: item.quantity,
          price: item.price,
          taxAmount: item.taxAmount,
          totalAmount: item.totalAmount,
          batchNumber: item.batchNumber || null
        })),
        isCancelled: order.status === 'CANCELLED',
        createdBy: 'System',
        approvedBy: 'System'
      };
    });

    return {
      data,
      pagination: {
        page,
        limit,
        totalCount,
        totalPages: Math.ceil(totalCount / limit)
      }
    };
  }

  static async getPurchasesReportDetails(filters: {
    franchiseId?: string;
    startDate?: Date | string;
    endDate?: Date | string;
    vendorId?: string;
    status?: string;
    search?: string;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, Number(filters.page) || 1);
    const limit = filters.search
      ? 1000
      : Math.max(1, Math.min(1000, Number(filters.limit) || 50));
    const skip = filters.search ? 0 : (page - 1) * limit;

    const { start: pStart, end: pEnd } = parseInclusiveDates(filters.startDate, filters.endDate);
    const poDateQuery = {
      ...(pStart ? { gte: pStart } : {}),
      ...(pEnd ? { lte: pEnd } : {})
    };

    const whereClause: any = {
      // HQ's own orders may carry no branch at all.
      AND: [(await gstBooks(filters.franchiseId)).orders],
      ...((pStart || pEnd) ? { createdAt: poDateQuery } : {}),
      ...(filters.vendorId ? { vendorId: filters.vendorId } : {}),
      ...(filters.status ? { status: filters.status as any } : {}),
      ...(filters.search ? {
        OR: [
          { poNumber: { contains: filters.search, mode: 'insensitive' } },
          { vendor: { name: { contains: filters.search, mode: 'insensitive' } } }
        ]
      } : {})
    };

    const [totalCount, pos] = await Promise.all([
      prisma.procurementOrder.count({ where: whereClause }),
      prisma.procurementOrder.findMany({
        where: whereClause,
        include: {
          vendor: true,
          poItems: {
            include: {
              inventoryItem: true
            }
          },
          goodsReceipts: {
            include: {
              items: {
                include: {
                  inventoryItem: true
                }
              }
            }
          },
          invoices: true
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit
      })
    ]);

    const data = pos.map(po => {
      // Flatten all GRN items for this PO
      const allGrnItems = po.goodsReceipts.flatMap(grn => grn.items || []);

      const mappedItems = po.poItems.map(item => {
        const matchingGrnItem = allGrnItems.find(
          g => g.materialId === item.inventoryItemId || (g as any).inventoryItem?.name === item.inventoryItem?.name
        );

        const poPrice = item.price || 0;
        const actualGrnPrice = matchingGrnItem ? matchingGrnItem.price : poPrice;
        const priceVariance = Number((actualGrnPrice - poPrice).toFixed(2));
        const priceVariancePercent = poPrice > 0 ? Number((((actualGrnPrice - poPrice) / poPrice) * 100).toFixed(2)) : 0;

        const isFullyReceived = po.status === 'RECEIVED' || po.status === 'CLOSED';
        const receivedQty = matchingGrnItem
          ? (matchingGrnItem.acceptedQty || matchingGrnItem.receivedQty || 0)
          : (isFullyReceived ? item.quantity : 0);
        const rejectedQty = matchingGrnItem ? (matchingGrnItem.rejectedQty || 0) : 0;
        const pendingQty = Math.max(0, (item.quantity || 0) - receivedQty);

        const lineTaxableValue = Number(((matchingGrnItem ? receivedQty : item.quantity) * actualGrnPrice).toFixed(2));

        return {
          itemId: item.inventoryItemId || item.id,
          itemName: item.inventoryItem?.name || 'Unknown Material',
          unit: item.unit || item.inventoryItem?.unit || 'UNIT',
          orderedQty: item.quantity,
          receivedQty,
          rejectedQty,
          pendingQty,
          poPrice,
          actualGrnPrice,
          priceVariance,
          priceVariancePercent,
          priceOverridden: Boolean(matchingGrnItem?.priceOverridden),
          taxableValue: lineTaxableValue
        };
      });

      const totalBillAmount = po.invoices && po.invoices.length > 0
        ? po.invoices.reduce((sum, inv) => sum + (inv.amount || 0), 0)
        : po.totalAmount;

      return {
        id: po.id,
        createdAt: po.createdAt,
        poNumber: po.poNumber || po.id,
        vendorName: po.vendor?.name || '—',
        vendorGstin: po.vendor?.gstNumber || '—',
        vendorState: po.vendor?.state || '—',
        status: po.status,
        paymentMode: po.paymentStatus === 'PAID' ? 'CASH' : 'CREDIT',
        paymentStatus: po.paymentStatus,
        subtotal: po.subtotal || 0,
        cgst: po.cgst || 0,
        sgst: po.sgst || 0,
        igst: po.igst || 0,
        freight: po.freightCost || 0,
        totalAmount: po.totalAmount,
        finalBillAmount: totalBillAmount,
        advancePaid: po.paid || po.advancePaid || 0,
        balance: po.balance,
        items: mappedItems,
        isCancelled: po.status === 'CANCELLED',
        createdBy: 'System',
        approvedBy: po.approvedBy || 'System'
      };
    });

    return {
      data,
      pagination: {
        page,
        limit,
        totalCount,
        totalPages: Math.ceil(totalCount / limit)
      }
    };
  }

  /**
   * Payment has no franchiseId column of its own — it's derived via the
   * (optional, to-one) account/order relations. A plain nested-relation OR
   * filter silently drops any Payment whose accountId AND orderId are both
   * null (most vendor/expense/manual payments, since createPayment doesn't
   * always resolve an account tied to the caller's franchise), which is why
   * Day Book / All Transactions were coming back empty even with real posted
   * payments in the DB. When franchiseId is unscoped (SUPER_ADMIN), skip the
   * filter entirely instead of building a no-op relation-existence check.
   */
  private static async paymentFranchiseWhere(franchiseId?: string): Promise<any> {
    if (!franchiseId) return {};
    const hq = await FranchiseService.getHqFranchiseOrNull(prisma);
    const own = [{ account: { franchiseId } }, { accountId: null, order: { franchiseId } }];
    // Payments tied to neither an account nor an order are HQ's: a branch must not see them.
    return { OR: hq?.id === franchiseId ? [...own, { account: { franchiseId: null } }, { accountId: null, orderId: null }] : own };
  }

  /** Money that left: the stored direction, or for old rows without one, the kind of payment. */
  private static readonly PAYMENT_OUTFLOW_FILTER: any = {
    OR: [
      { flow: 'OUT' },
      { flow: null, OR: [
        { entityType: 'VENDOR' },
        { sourceModule: 'EXPENSE' },
        { type: 'INTERNAL_TRANSFER', OR: [{ paymentNumber: null }, { NOT: { paymentNumber: { endsWith: '-IN' } } }] }
      ] }
    ]
  };

  private static paymentDirection(p: any): 'IN' | 'OUT' {
    return resolvePaymentFlow(p) || (p.entityType === 'VENDOR' || p.sourceModule === 'EXPENSE' ? 'OUT' : 'IN');
  }

  /** Money that really moved. Return credits are SUCCESS too but move none; a branch's payment to HQ does. */
  private static readonly MONEY_MOVED: any = { type: { not: 'REVERSAL' }, OR: [{ status: 'PAID' }, { status: 'SUCCESS', sourceModule: 'FRANCHISE', accountId: { not: null } }] };

  static async getDayBookReport(filters: {
    franchiseId?: string;
    startDate?: Date | string;
    endDate?: Date | string;
    paymentMode?: string;
    voucherType?: string;
    page?: number;
    limit?: number;
  }) {
    const hq = await FranchiseService.getHqFranchiseOrNull(prisma);
    const franchiseWhere = await this.paymentFranchiseWhere(filters.franchiseId);
    const { start, end } = parseInclusiveDates(filters.startDate, filters.endDate);

    // The books open with what the accounts held then: their balance now, less
    // everything that moved on them since.
    const accounts = await prisma.account.findMany({
      where: filters.franchiseId ? { OR: [{ franchiseId: filters.franchiseId }, ...(hq?.id === filters.franchiseId ? [{ franchiseId: null }] : [])] } : {},
      select: { id: true, balance: true }
    });
    const since = { AND: [{ accountId: { in: accounts.map(a => a.id) } }, this.MONEY_MOVED], isCancelled: false, ...(start ? { createdAt: { gte: start } } : {}) };
    const [movedSince, outSince] = await Promise.all([
      prisma.payment.aggregate({ where: since, _sum: { paidAmount: true } }),
      prisma.payment.aggregate({ where: { AND: [since, this.PAYMENT_OUTFLOW_FILTER] }, _sum: { paidAmount: true } })
    ]);
    const openingBalance = round2(accounts.reduce((sum, a) => sum + a.balance, 0)
      - (movedSince._sum.paidAmount || 0) + 2 * (outSince._sum.paidAmount || 0));

    const page = Math.max(1, Number(filters.page) || 1);
    const limit = Math.max(1, Math.min(1000, Number(filters.limit) || 50));
    const skip = (page - 1) * limit;

    const dateQuery = {
      ...(start ? { gte: start } : {}),
      ...(end ? { lte: end } : {})
    };

    const whereClause: any = {
      AND: [franchiseWhere, this.MONEY_MOVED],
      isCancelled: false,
      ...((start || end) ? { createdAt: dateQuery } : {}),
      ...(filters.paymentMode ? { paymentMode: filters.paymentMode as any } : {}),
      ...(filters.voucherType ? { sourceModule: filters.voucherType as any } : {})
    };

    const [totalCount, payments, rangeAllAgg, rangeOutAgg] = await Promise.all([
      prisma.payment.count({ where: whereClause }),
      prisma.payment.findMany({
        where: whereClause,
        include: {
          order: {
            include: { customer: true }
          },
          invoice: true,
          account: true,
          vendorInvoice: {
            include: { vendor: true }
          }
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit
      }),
      prisma.payment.aggregate({ where: whereClause, _sum: { paidAmount: true } }),
      prisma.payment.aggregate({ where: { AND: [whereClause, this.PAYMENT_OUTFLOW_FILTER] }, _sum: { paidAmount: true } })
    ]);

    const expenseIds = Array.from(new Set(
      payments.filter(p => p.sourceModule === 'EXPENSE' && p.linkedDocId).map(p => p.linkedDocId as string)
    ));
    const linkedExpenses = expenseIds.length
      ? await prisma.expense.findMany({ where: { id: { in: expenseIds } }, select: { id: true, payee: true, category: true } })
      : [];
    const expenseById = new Map(linkedExpenses.map(e => [e.id, e]));

    const data = await Promise.all(payments.map(async p => {
      const flow = this.paymentDirection(p);
      let partyName = await this.resolvePartyName(p.entityType, p.entityId);

      if (!partyName) {
        if (p.order?.customerName) {
          partyName = p.order.customerName;
        } else if (p.order?.customer?.name) {
          partyName = p.order.customer.name;
        } else if (p.vendorInvoice?.vendor?.name) {
          partyName = p.vendorInvoice.vendor.name;
        } else if (p.sourceModule === 'EXPENSE') {
          const linkedExpense = p.linkedDocId ? expenseById.get(p.linkedDocId) : undefined;
          partyName = linkedExpense?.payee || (p.entityId ? p.entityId : linkedExpense?.category ? linkedExpense.category : null);
        }
      }

      let transactionType = 'Payment';
      if (p.vendorInvoice || p.entityType === 'VENDOR') {
        transactionType = 'Purchase';
      } else if (p.sourceModule === 'POS' || p.order || p.invoice) {
        transactionType = 'Sale';
      } else if (p.sourceModule === 'EXPENSE') {
        transactionType = 'Expense';
      } else if (p.type === 'INTERNAL_TRANSFER') {
        transactionType = 'Transfer';
      } else if (p.entityType === 'CUSTOMER') {
        transactionType = flow === 'IN' ? 'Receipt' : 'Payment';
      }

      const total = Number(p.order?.totalAmount ?? p.invoice?.totalAmount ?? p.vendorInvoice?.amount ?? p.paidAmount);
      const moneyIn = flow === 'IN' ? Number(p.paidAmount) : null;
      const moneyOut = flow === 'OUT' ? Number(p.paidAmount) : null;
      const refNo = p.paymentNumber || p.transactionRef || (p.order?.invoiceNum ? `INV-${p.order.invoiceNum}` : p.id?.slice(-8) || p.id);

      return {
        id: p.id,
        createdAt: p.createdAt,
        date: p.createdAt,
        time: p.createdAt.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }),
        name: partyName || null,
        partyName: partyName || null,
        refNo,
        paymentNumber: p.paymentNumber,
        type: transactionType,
        transactionType,
        paymentType: p.paymentMode,
        paymentMode: p.paymentMode,
        total,
        moneyIn,
        moneyOut,
        amount: p.paidAmount,
        paidAmount: p.paidAmount,
        accountingType: flow === 'IN' ? 'DEBIT' : 'CREDIT',
        flow,
        particulars: p.transactionRef || (transactionType === 'Purchase' ? 'Vendor Purchase Payment' : transactionType === 'Sale' ? 'Sales Payment Receipt' : transactionType === 'Expense' ? 'Expense Payment' : `${transactionType} Voucher`),
        status: p.status,
        isCancelled: p.isCancelled,
        createdBy: p.createdBy || 'System',
        approvedBy: p.approvedBy || 'System',
        accountName: p.account?.name || null,
        orderId: p.orderId,
        invoiceId: p.invoiceId,
        vendorInvoiceId: p.vendorInvoiceId
      };
    }));

    const rangeOutflows = rangeOutAgg._sum.paidAmount || 0;
    const rangeInflows = round2((rangeAllAgg._sum.paidAmount || 0) - rangeOutflows);

    return {
      data,
      openingBalance,
      closingBalance: round2(openingBalance + rangeInflows - rangeOutflows),
      totalDebit: rangeInflows,
      totalCredit: rangeOutflows,
      totalMoneyIn: rangeInflows,
      totalMoneyOut: rangeOutflows,
      pagination: {
        page,
        limit,
        totalCount,
        totalPages: Math.ceil(totalCount / limit)
      }
    };
  }

  static async getFinancialTransactionsReport(filters: {
    franchiseId?: string;
    startDate?: Date | string;
    endDate?: Date | string;
    type?: string;
    status?: string;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, Number(filters.page) || 1);
    const limit = Math.max(1, Math.min(1000, Number(filters.limit) || 50));
    const skip = (page - 1) * limit;

    const { start: txStart, end: txEnd } = parseInclusiveDates(filters.startDate, filters.endDate);
    const dateQuery = {
      ...(txStart ? { gte: txStart } : {}),
      ...(txEnd ? { lte: txEnd } : {})
    };

    const whereClause: any = {
      AND: [await this.paymentFranchiseWhere(filters.franchiseId), filters.status ? { status: filters.status } : this.MONEY_MOVED],
      isCancelled: false,
      ...((txStart || txEnd) ? { createdAt: dateQuery } : {})
    };

    if (filters.type) {
      const isDebit = filters.type === 'DEBIT' || filters.type === 'IN';
      whereClause.AND.push(isDebit ? { OR: [{ flow: 'IN' }, { flow: null, NOT: { entityType: 'VENDOR' } }] } : this.PAYMENT_OUTFLOW_FILTER);
    }

    const [totalCount, payments, allAgg, outAgg] = await Promise.all([
      prisma.payment.count({ where: whereClause }),
      prisma.payment.findMany({
        where: whereClause,
        include: {
          order: {
            include: {
              customer: true,
              payments: true,
              // See sumOrderPaidWithAllocations — a multi-invoice receipt's
              // share of this order lives here, not in `order.payments`
              // (that Payment's orderId is null).
              invoice: { select: { allocations: { select: { amount: true, payment: { select: { status: true, isCancelled: true } } } } } }
            }
          },
          invoice: true,
          account: true,
          vendorInvoice: { include: { vendor: true } }
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit
      }),
      prisma.payment.aggregate({ where: whereClause, _sum: { paidAmount: true } }),
      prisma.payment.aggregate({ where: { AND: [whereClause, this.PAYMENT_OUTFLOW_FILTER] }, _sum: { paidAmount: true } })
    ]);

    const expenseIds = Array.from(new Set(
      payments.filter(p => p.sourceModule === 'EXPENSE' && p.linkedDocId).map(p => p.linkedDocId as string)
    ));
    const linkedExpenses = expenseIds.length
      ? await prisma.expense.findMany({ where: { id: { in: expenseIds } }, select: { id: true, payee: true, category: true } })
      : [];
    const expenseById = new Map(linkedExpenses.map(e => [e.id, e]));

    const data = await Promise.all(payments.map(async p => {
      const flow = this.paymentDirection(p);
      let partyName = await this.resolvePartyName(p.entityType, p.entityId);

      if (!partyName) {
        if (p.order?.customerName) {
          partyName = p.order.customerName;
        } else if (p.order?.customer?.name) {
          partyName = p.order.customer.name;
        } else if (p.vendorInvoice?.vendor?.name) {
          partyName = p.vendorInvoice.vendor.name;
        } else if (p.sourceModule === 'EXPENSE') {
          const linkedExpense = p.linkedDocId ? expenseById.get(p.linkedDocId) : undefined;
          partyName = linkedExpense?.payee || (p.entityId ? p.entityId : linkedExpense?.category ? linkedExpense.category : null);
        }
      }

      const particulars =
        p.transactionRef ||
        (p.order?.invoiceNum ? `POS Sale #${p.order.invoiceNum}` : null) ||
        (p.sourceModule === 'EXPENSE' ? 'Expense Payment' : null) ||
        (p.sourceModule === 'POS' ? 'Counter Billing Payment' : null) ||
        (p.entityType === 'VENDOR' ? 'Vendor Payment' : p.entityType === 'CUSTOMER' ? 'Customer Payment' : p.sourceModule ? `${p.sourceModule} Payment` : 'Payment Voucher');

      const orderTotal = Number(p.order?.totalAmount ?? p.invoice?.totalAmount ?? p.vendorInvoice?.amount ?? p.paidAmount);
      const paidForOrder = p.order?.payments?.length
        ? this.sumOrderPaidWithAllocations(
          p.order.payments,
          (p.order as any).invoice?.allocations,
          (x) => !x.isCancelled && (x.status === 'PAID' || x.status === 'SUCCESS')
        )
        : Number(p.paidAmount);
      const receivableAmount = Number(p.paidAmount);
      const balanceAmount = Math.max(0, orderTotal - paidForOrder);

      return {
        id: p.id,
        createdAt: p.createdAt,
        refNo: p.paymentNumber || p.id,
        paymentNumber: p.paymentNumber,
        name: partyName || null,
        partyName: partyName || null,
        particulars,
        description: particulars,
        entity: partyName || particulars,
        entityType: p.entityType,
        entityId: p.entityId,
        paymentMode: p.paymentMode,
        method: p.paymentMode,
        paymentType: p.paymentMode,
        type: p.paymentMode,
        accountingType: flow === 'IN' ? 'DEBIT' : 'CREDIT',
        flow,
        amount: receivableAmount,
        paidAmount: receivableAmount,
        orderTotal,
        totalAmount: orderTotal,
        receivableAmount,
        balanceAmount,
        status: p.status,
        isCancelled: p.isCancelled,
        createdBy: p.createdBy || 'System',
        approvedBy: p.approvedBy || 'System',
        accountName: p.account?.name || null
      };
    }));

    const totalTransactionAmount = payments.reduce((s, p) => s + Number(p.order?.totalAmount ?? p.invoice?.totalAmount ?? p.vendorInvoice?.amount ?? p.paidAmount), 0);
    const totalReceivedAmount = round2((allAgg._sum.paidAmount || 0) - (outAgg._sum.paidAmount || 0));
    const totalRemainingBalance = Math.max(0, totalTransactionAmount - totalReceivedAmount);

    return {
      data,
      totalAmount: totalTransactionAmount,
      receivableAmount: totalReceivedAmount,
      balanceAmount: totalRemainingBalance,
      totalDebit: totalReceivedAmount,
      totalCredit: outAgg._sum.paidAmount || 0,
      pagination: {
        page,
        limit,
        totalCount,
        totalPages: Math.ceil(totalCount / limit)
      }
    };
  }

  // Atomic row-level UPDATE...increment (same NumberSequence pattern as
  // GRNService.nextSequence) — a COUNT-based sequence let two payments
  // committed in the same window both read the same count and land on the
  // identical paymentNumber (this is how "VPAY-20260820-0001" ended up
  // posted twice for two distinct Payment rows). The idempotencyKey check
  // upstream in createPayment stops a genuine retry from creating a second
  // row at all; this stops two DIFFERENT concurrent payments from racing
  // each other onto the same number (which, now that paymentNumber is
  // DB-unique, would otherwise fail the second payment outright instead of
  // just mislabeling it).
  private static async nextPaymentSequence(tx: any, key: string): Promise<number> {
    const seq = await tx.numberSequence.upsert({
      where: { key },
      create: { key, value: 1 },
      update: { value: { increment: 1 } }
    });
    return seq.value;
  }

  private static async generatePaymentNumber(tx: any, isVendorPayment?: boolean): Promise<string> {
    const now = new Date();
    const year = now.getFullYear();
    if (isVendorPayment) {
      const yearStr = year.toString();
      const monthStr = (now.getMonth() + 1).toString().padStart(2, '0');
      const dateStr = now.getDate().toString().padStart(2, '0');
      const dateKey = `${yearStr}${monthStr}${dateStr}`;

      const seq = await this.nextPaymentSequence(tx, `VPAY_${dateKey}`);
      return `VPAY-${dateKey}-${seq.toString().padStart(4, '0')}`;
    }

    const seq = await this.nextPaymentSequence(tx, `PAY_${year}`);
    return `PAY-${year}-${seq.toString().padStart(4, '0')}`;
  }

  static async getTrialBalanceReport(filtersInput?: any) {
    const { franchiseId, startDate, endDate } = normalizeReportFilters(filtersInput);
    const { start, end } = parseInclusiveDates(startDate, endDate);
    const dateFilter = (start || end) ? {
      createdAt: {
        ...(start ? { gte: start } : {}),
        ...(end ? { lte: end } : {})
      }
    } : {};
    const books = await booksWhere(franchiseId);

    // 1. Fetch Cash, Bank, and UPI accounts
    const accounts = await prisma.account.findMany({
      where: {
        ...books,
        status: "ACTIVE"
      }
    });

    const cashBalance = accounts.filter(a => a.type === "CASH").reduce((s, a) => s + (a.balance || 0), 0);
    const bankBalance = accounts.filter(a => a.type === "BANK").reduce((s, a) => s + (a.balance || 0), 0);
    const upiBalance = accounts.filter(a => a.type === "UPI").reduce((s, a) => s + (a.balance || 0), 0);

    // 2. Fetch Customer ledger entries for dynamic Sundry Debtors
    const customers = await prisma.customer.findMany({
      where: books,
      include: {
        ledgerEntries: {
          // A balance is everything up to the end date, opening balance included.
          where: end ? { createdAt: { lte: end } } : {}
        }
      }
    });

    const customerRows: any[] = [];
    let totalDebtorsDebit = 0;
    let totalDebtorsCredit = 0;

    for (const cust of customers) {
      let debits = 0;
      let credits = 0;
      for (const entry of cust.ledgerEntries) {
        if (entry.type === "DEBIT") {
          debits += entry.amount;
        } else {
          credits += entry.amount;
        }
      }
      const net = debits - credits;
      if (net > 0) {
        customerRows.push({ name: cust.name, debit: net, credit: 0 });
        totalDebtorsDebit += net;
      } else if (net < 0) {
        customerRows.push({ name: cust.name, debit: 0, credit: Math.abs(net) });
        totalDebtorsCredit += Math.abs(net);
      }
    }

    // 3. Sundry Creditors: the vendor ledger holds bills, opening balances,
    // payments, advances and debit notes, so it is the balance itself.
    const sundryCreditorsBalance = (await vendorBalances(books, end)).reduce((sum, v) => sum + v.balance, 0);

    // 4. Calculate Sales Revenue
    const salesAggregate = await prisma.order.aggregate({
      where: {
        ...(franchiseId ? { franchiseId } : {}),
        status: { not: "CANCELLED" as any },
        ...dateFilter
      },
      _sum: { totalAmount: true }
    });
    const totalSales = salesAggregate._sum.totalAmount || 0;

    // 5. Calculate Purchase Costs — same VendorInvoice-based source as
    // getProfitAndLoss's Purchases line (see there for the full rationale),
    // so P&L and Trial Balance can no longer disagree on this figure.
    const purchaseAggregate = await prisma.vendorInvoice.aggregate({
      where: {
        procurementOrder: { ...books, status: { not: "CANCELLED" as any } },
        ...buildBillDateFilter(startDate, endDate)
      },
      _sum: { amount: true }
    });
    const totalPurchases = purchaseAggregate._sum.amount || 0;

    // 6. Calculate Indirect Expenses
    const expenseDateFilter = (start || end) ? {
      date: {
        ...(start ? { gte: start } : {}),
        ...(end ? { lte: end } : {})
      }
    } : {};
    const expenseAggregate = await prisma.expense.aggregate({
      where: {
        ...books,
        isCancelled: false,
        ...expenseDateFilter
      },
      _sum: { amount: true }
    });
    const totalExpenses = expenseAggregate._sum.amount || 0;

    const result = [
      { name: "Fixed Assets", debit: 0, credit: 0 },
      { name: "Non Current Assets", debit: 0, credit: 0 },
      ...customerRows,
      { name: "Input Duties & Taxes", debit: 0, credit: 0 },
      { name: "Bank Accounts", debit: bankBalance >= 0 ? bankBalance : 0, credit: bankBalance < 0 ? Math.abs(bankBalance) : 0 },
      { name: "Cash Accounts", debit: cashBalance >= 0 ? cashBalance : 0, credit: cashBalance < 0 ? Math.abs(cashBalance) : 0 },
      { name: "Other Current Assets", debit: upiBalance >= 0 ? upiBalance : 0, credit: upiBalance < 0 ? Math.abs(upiBalance) : 0 },
      { name: "Other Assets", debit: 0, credit: 0 },
      { name: "Capital Account", debit: 0, credit: 0 },
      { name: "Long-term Liabilities", debit: 0, credit: 0 },
      { name: "Sundry Creditors", debit: sundryCreditorsBalance < 0 ? Math.abs(sundryCreditorsBalance) : 0, credit: sundryCreditorsBalance >= 0 ? sundryCreditorsBalance : 0 },
      { name: "Outward Duties & Taxes", debit: 0, credit: 0 },
      { name: "Other Current Liabilities", debit: 0, credit: 0 },
      { name: "Other Liabilities", debit: 0, credit: 0 },
      { name: "Sale (Revenue) Account", debit: 0, credit: totalSales },
      { name: "Other Incomes (Direct)", debit: 0, credit: 0 },
      { name: "Other Incomes (Indirect)", debit: 0, credit: 0 },
      { name: "Purchase Accounts", debit: totalPurchases, credit: 0 },
      { name: "Direct Expenses", debit: 0, credit: 0 },
      { name: "Indirect Expenses", debit: totalExpenses, credit: 0 }
    ];

    return result;
  }

  static async getBalanceSheetReport(filters: {
    franchiseId?: string;
    startDate?: Date;
    endDate?: Date;
  }) {
    const books = await booksWhere(filters.franchiseId);
    const { end: asOf } = parseInclusiveDates(filters.startDate, filters.endDate);

    // 1. Fetch Cash, Bank, and UPI accounts
    const accounts = await prisma.account.findMany({
      where: {
        ...books,
        status: "ACTIVE"
      }
    });

    const cashBalance = accounts.filter(a => a.type === "CASH").reduce((s, a) => s + (a.balance || 0), 0);
    const bankBalance = accounts.filter(a => a.type === "BANK").reduce((s, a) => s + (a.balance || 0), 0);
    const upiBalance = accounts.filter(a => a.type === "UPI").reduce((s, a) => s + (a.balance || 0), 0);

    // 2. Fetch Inventory Stock Valuation using operational costing (currentStock * costPrice)
    const invReport = await this.getInventoryValuationReport(filters.franchiseId);
    const inventoryValuation = invReport?.summary?.totalStockValue || 0;

    // 3. Fetch Customer ledger entries for dynamic Sundry Debtors
    const customers = await prisma.customer.findMany({
      where: books,
      include: {
        ledgerEntries: {
          // A balance is everything up to the end date, opening balance included.
          where: asOf ? { createdAt: { lte: asOf } } : {}
        }
      }
    });

    let totalDebtorsDebit = 0;
    for (const cust of customers) {
      let debits = 0;
      let credits = 0;
      for (const entry of cust.ledgerEntries) {
        if (entry.type === "DEBIT") {
          debits += entry.amount;
        } else {
          credits += entry.amount;
        }
      }
      const net = debits - credits;
      if (net > 0) {
        totalDebtorsDebit += net;
      }
    }

    // 4. Vendors, from their ledger (see getTrialBalanceReport): what we owe
    // is a liability, an advance a vendor still holds is our asset.
    const vendors = await vendorBalances(books, asOf);
    const sundryCreditorsBalance = vendors.reduce((sum, v) => sum + Math.max(0, v.balance), 0);
    const vendorAdvances = vendors.reduce((sum, v) => sum + Math.max(0, -v.balance), 0);

    // 5. Fetch Profit & Loss metrics to align Net Profit accounting basis ((Revenue - COGS) - Expenses)
    const plReport = await this.getProfitAndLoss(filters);
    const totalSales = plReport.revenue;
    const totalCOGS = plReport.cogs;
    const totalExpenses = plReport.expenses;
    const netProfit = plReport.netProfit;

    const currentAssetsAmount = cashBalance + bankBalance + upiBalance + totalDebtorsDebit + vendorAdvances + inventoryValuation;
    const currentLiabilitiesAmount = sundryCreditorsBalance;

    // Build sundry debtors breakdown
    const sundryDebtors: { name: string; amount: number }[] = [];
    for (const cust of customers) {
      let debits = 0;
      let credits = 0;
      for (const entry of cust.ledgerEntries) {
        if (entry.type === "DEBIT") debits += entry.amount;
        else credits += entry.amount;
      }
      const net = debits - credits;
      if (net > 0) sundryDebtors.push({ name: cust.name, amount: net });
    }

    const sundryCreditors = vendors.filter(v => v.balance > 0).map(v => ({ name: v.name, amount: v.balance }));

    // Build individual account details
    const accountDetails = accounts.map(a => ({ name: a.name, type: a.type, balance: a.balance || 0 }));

        const totalAssets = currentAssetsAmount;
    const totalLiabilities = currentLiabilitiesAmount;
    const totalEquity = netProfit;
    const totalLiabilitiesAndEquity = totalLiabilities + totalEquity;
    const balancingDifference = totalAssets - totalLiabilitiesAndEquity;

    return {
      assets: [
        { name: "Fixed Assets", amount: 0, notes: "—" },
        { name: "Non Current Assets", amount: 0, notes: "—" },
        { name: "Current Assets", amount: currentAssetsAmount > 0 ? currentAssetsAmount : 0, notes: "Includes Cash, Bank, Debtors, and Inventory Valuation" },
        { name: "  • Cash & Bank Liquidity", amount: cashBalance + bankBalance + upiBalance, notes: "Cash, Bank, and UPI accounts" },
        { name: "  • Sundry Debtors", amount: totalDebtorsDebit, notes: "Customer outstanding receivables" },
        { name: "  • Advances to Vendors", amount: vendorAdvances, notes: "Paid to vendors, not yet billed" },
        { name: "  • Inventory Stock Valuation", amount: inventoryValuation, notes: "Stock in hand valued at cost price" },
        { name: "Other Assets", amount: 0, notes: "—" }
      ],
      liabilities: [
        { name: "Capital Account", amount: 0, notes: "—" },
        { name: "Long-term Liabilities", amount: 0, notes: "—" },
        { name: "Current Liabilities", amount: currentLiabilitiesAmount, notes: "Includes Sundry Creditors / Vendor Payables" },
        { name: "Other Liabilities", amount: 0, notes: "—" },
        { name: "Retained Earnings / Profit & Loss Balance", amount: netProfit, notes: "Aligned with Profit & Loss Net Profit ((Revenue - COGS) - Expenses)" }
      ],
      details: {
        sundryDebtors,
        sundryCreditors,
        accounts: accountDetails,
        cashBalance,
        bankBalance,
        upiBalance,
        totalDebtorsDebit,
        inventoryValuation,
        sundryCreditorsBalance,
        totalSales,
        totalCOGS,
        totalExpenses,
        netProfit,
        totalAssets,
        totalLiabilities,
        totalEquity,
        totalLiabilitiesAndEquity,
        balancingDifference,
        isBalanced: Math.abs(balancingDifference) < 0.01
      }
    };
  }

  static async getBillWiseProfitReport(filters: {
    franchiseId?: string;
    startDate?: Date | string;
    endDate?: Date | string;
  }) {
    const { start, end } = parseInclusiveDates(filters.startDate, filters.endDate);
    const orders = await prisma.order.findMany({
      where: {
        ...(filters.franchiseId ? { franchiseId: filters.franchiseId } : {}),
        status: "COMPLETED",
        ...((start || end) ? {
          createdAt: {
            ...(start ? { gte: start } : {}),
            ...(end ? { lte: end } : {})
          }
        } : {})
      },
      include: {
        customer: true,
        orderItems: {
          include: {
            product: {
              include: {
                recipe: {
                  include: {
                    recipeItems: {
                      include: {
                        inventoryItem: true
                      }
                    }
                  }
                }
              }
            }
          }
        }
      },
      orderBy: { createdAt: "desc" }
    });

    const rows = orders.map(order => {
      let cost = 0;
      for (const item of order.orderItems) {
        // Prefer the real cost captured at sale time (see pos.service.ts) over
        // a live recompute from today's costPrice.
        if (item.totalCost !== null && item.totalCost !== undefined) {
          cost += item.totalCost;
          continue;
        }
        let itemCost = 0;
        const recipeItems = item.product?.recipe?.recipeItems || [];
        if (recipeItems.length > 0) {
          for (const ri of recipeItems) {
            const materialCost = ri.inventoryItem?.costPrice || ri.inventoryItem?.basePrice || 0;
            itemCost += ri.quantityRequired * materialCost;
          }
        } else {
          itemCost = item.product?.basePrice || 0;
        }
        cost += itemCost * item.quantity;
      }

      const total = order.totalAmount;
      const profit = total - cost;
      const margin = total > 0 ? Number(((profit / total) * 100).toFixed(2)) : 0;

      return {
        date: order.createdAt.toISOString().split("T")[0],
        invoiceNumber: order.invoiceNum || `INV-${order.id.slice(0, 8).toUpperCase()}`,
        partyName: order.customer?.name || "Cash Customer",
        total,
        cost: Number(cost.toFixed(2)),
        profit: Number(profit.toFixed(2)),
        margin
      };
    });

    return rows;
  }

  static async getAccountTransactionSummary(filters: {
    franchiseId?: string;
    accountName: string;
    startDate?: Date;
    endDate?: Date;
  }) {
    const { franchiseId, accountName, startDate, endDate } = filters;
    const start = startDate || new Date(new Date().getFullYear(), 3, 1); // April 1st (FY start)
    const end = endDate || new Date();

    // Generate month buckets between start and end
    const months: { label: string; from: Date; to: Date }[] = [];
    const cursor = new Date(start.getFullYear(), start.getMonth(), 1);
    while (cursor <= end) {
      const monthStart = new Date(cursor);
      const monthEnd = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 0, 23, 59, 59);
      const isFirst = months.length === 0;
      const isLast = monthEnd >= end;
      const label = cursor.toLocaleString('en-US', { month: 'long', year: 'numeric' });
      const fromDate = isFirst ? start : monthStart;
      const toDate = isLast ? end : monthEnd;
      const fromStr = `${String(fromDate.getDate()).padStart(2, '0')}/${String(fromDate.getMonth() + 1).padStart(2, '0')}/${fromDate.getFullYear()}`;
      const toStr = `${String(toDate.getDate()).padStart(2, '0')}/${String(toDate.getMonth() + 1).padStart(2, '0')}/${toDate.getFullYear()}`;
      months.push({
        label: isFirst ? `${label} ( from ${fromStr} )` : isLast ? `${label} ( to ${toStr} )` : label,
        from: fromDate,
        to: toDate
      });
      cursor.setMonth(cursor.getMonth() + 1);
    }

    // Determine account type for querying
    const acctLower = accountName.toLowerCase();
    const isSundryDebtor = acctLower.includes('sundry debtor') || acctLower.includes('current asset');
    const isSundryCreditor = acctLower.includes('sundry creditor') || acctLower.includes('current liabilit');
    const isSaleRevenue = acctLower.includes('sale') || acctLower.includes('revenue') || acctLower.includes('income');
    const isPurchase = acctLower.includes('purchase');
    const isExpense = acctLower.includes('expense');
    const isCash = acctLower.includes('cash');
    const isBank = acctLower.includes('bank');

    const summaryRows: any[] = [];
    let runningBalance = 0;
    const balanceType = (isSundryCreditor || isSaleRevenue) ? 'Cr.' : 'Dr.';

    for (const month of months) {
      let debit = 0;
      let credit = 0;

      if (isSundryDebtor) {
        // Query customer ledger entries
        const entries = await prisma.customerLedger.findMany({
          where: {
            customer: { franchiseId },
            createdAt: { gte: month.from, lte: month.to }
          }
        });
        for (const e of entries) {
          if (e.type === 'DEBIT') debit += e.amount;
          else credit += e.amount;
        }
      } else if (isSaleRevenue) {
        // Sales = credit entries
        const salesAgg = await prisma.order.aggregate({
          where: {
            franchiseId,
            status: { not: 'CANCELLED' },
            createdAt: { gte: month.from, lte: month.to }
          },
          _sum: { totalAmount: true }
        });
        credit = salesAgg._sum.totalAmount || 0;
      } else if (isPurchase) {
        // Same VendorInvoice-based source as getProfitAndLoss/
        // getTrialBalanceReport's Purchase Accounts line — the actually
        // recognized (GRN-actual-price-derived) liability, not the PO's
        // ordered commitment.
        const purchAgg = await prisma.vendorInvoice.aggregate({
          where: {
            procurementOrder: { ...(await booksWhere(franchiseId)), status: { not: 'CANCELLED' } },
            ...buildBillDateFilter(month.from, month.to)
          },
          _sum: { amount: true }
        });
        debit = purchAgg._sum.amount || 0;
      } else if (isExpense) {
        const expAgg = await prisma.expense.aggregate({
          where: {
            franchiseId,
            isCancelled: false,
            createdAt: { gte: month.from, lte: month.to }
          },
          _sum: { amount: true }
        });
        debit = expAgg._sum.amount || 0;
      } else if (isCash || isBank) {
        // Query payments for cash/bank accounts
        const payments = await prisma.payment.findMany({
          where: {
            account: { franchiseId, type: isCash ? 'CASH' : 'BANK' },
            createdAt: { gte: month.from, lte: month.to }
          }
        });
        for (const p of payments) {
          const isOut = p.entityType === 'VENDOR' || p.sourceModule === 'EXPENSE' || p.type === 'INTERNAL_TRANSFER';
          if (isOut) credit += p.paidAmount;
          else debit += p.paidAmount;
        }
      }

      runningBalance += (debit - credit);
      const absBalance = Math.abs(runningBalance);

      summaryRows.push({
        month: month.label,
        debit,
        credit,
        closingBalance: `${absBalance.toLocaleString('en-IN')} ${runningBalance >= 0 ? 'Dr.' : 'Cr.'}`
      });
    }

    return {
      accountName,
      openingBalance: `0 ${balanceType}`,
      rows: summaryRows,
      totalDebit: summaryRows.reduce((s, r) => s + r.debit, 0),
      totalCredit: summaryRows.reduce((s, r) => s + r.credit, 0),
      closingBalance: summaryRows.length > 0 ? summaryRows[summaryRows.length - 1].closingBalance : `0 ${balanceType}`
    };
  }

  static async getPartyStatement(filters: {
    franchiseId?: string;
    customerId?: string;
    vendorId?: string;
    dealerId?: string;
    partyId?: string;
    partyType?: 'CUSTOMER' | 'DEALER' | 'VENDOR' | 'FRANCHISE';
    partyName?: string;
    search?: string;
    startDate?: Date;
    endDate?: Date;
    page?: number;
    limit?: number;
  }) {
    const { franchiseId, startDate, endDate } = filters;
    const targetPartyId = (filters.partyId || filters.customerId || filters.vendorId || filters.dealerId || '').trim();
    const targetPartyName = (filters.partyName || filters.search || '').trim();
    const { start, end } = parseInclusiveDates(startDate, endDate);

    // A branch sees the parties and money of its own sales, and its own
    // vendors. What other franchises owe is HQ's.
    const hq = await FranchiseService.getHqFranchiseOrNull();
    const branchId = franchiseId && franchiseId !== hq?.id ? franchiseId : null;
    const vendorsOfBooks = franchiseId ? { franchiseId: branchId } : {};

    // Fetch all customers, dealers, vendors, and franchises for dropdown & identification
    const [customersList, dealersList, vendorsList, franchisesList] = await Promise.all([
      prisma.customer.findMany({
        where: franchiseId ? { franchiseId } : {},
        select: { id: true, name: true, phone: true }
      }),
      prisma.dealer.findMany({
        where: franchiseId ? { franchiseId } : {},
        select: { id: true, name: true, phone: true }
      }),
      prisma.vendor.findMany({
        where: vendorsOfBooks,
        select: { id: true, name: true, contact: true }
      }),
      prisma.franchise.findMany({
        where: branchId ? { id: branchId } : {},
        select: { id: true, name: true, contactNum: true }
      })
    ]);

    const combinedParties = [
      ...customersList.map(c => ({ id: c.id, name: c.name, phone: c.phone, partyType: 'CUSTOMER' as const })),
      ...dealersList.map(d => ({ id: d.id, name: d.name, phone: d.phone, partyType: 'DEALER' as const })),
      ...vendorsList.map(v => ({ id: v.id, name: v.name, phone: v.contact, partyType: 'VENDOR' as const })),
      ...franchisesList.map(f => ({ id: f.id, name: f.name, phone: f.contactNum, partyType: 'FRANCHISE' as const }))
    ];

    // Determine target party
    let resolvedParty: { id: string; name: string; partyType: 'CUSTOMER' | 'DEALER' | 'VENDOR' | 'FRANCHISE' } | null = null;

    if (targetPartyId) {
      const match = combinedParties.find(p => p.id === targetPartyId);
      if (match) resolvedParty = match;
    }

    if (!resolvedParty && targetPartyName) {
      const q = targetPartyName.toLowerCase();
      const match = combinedParties.find(p => p.name.toLowerCase() === q)
        || combinedParties.find(p => p.name.toLowerCase().includes(q));
      if (match) resolvedParty = match;
    }

    type RawTxn = {
      date: Date;
      txnType: string;
      refNo: string;
      particular: string;
      paymentType: string;
      debit: number;
      side?: 'BILLED' | 'SETTLED';
      credit: number;
      total: number;
      partyName?: string;
      partyType?: string;
    };

    let rawTxns: RawTxn[] = [];
    let openingBal = 0;
    let accountingType: 'RECEIVABLE' | 'PAYABLE' = 'RECEIVABLE';

    if (resolvedParty) {
      const { id: partyId, partyType } = resolvedParty;

      // ── 1. DEALER ──
      if (partyType === 'DEALER') {
        accountingType = 'RECEIVABLE';
        const dealer = await prisma.dealer.findUnique({ where: { id: partyId } });
        openingBal = Number(dealer?.openingBalance) || 0;

        const [orders, payments, challans] = await Promise.all([
          prisma.order.findMany({
            where: {
              partyType: 'DEALER',
              partyId,
              status: { not: 'CANCELLED' },
              ...(start || end ? { createdAt: { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) } } : {})
            },
            include: { payments: { where: { isCancelled: false } } },
            orderBy: { createdAt: 'asc' }
          }),
          prisma.payment.findMany({
            where: {
              entityType: 'DEALER',
              entityId: partyId,
              isCancelled: false,
              status: { in: ['SUCCESS', 'PAID'] },
              orderId: null,
              ...(start || end ? { createdAt: { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) } } : {})
            },
            orderBy: { createdAt: 'asc' }
          }),
          prisma.deliveryChallan.findMany({
            where: {
              dealerId: partyId,
              ...(start || end ? { challanDate: { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) } } : {})
            },
            orderBy: { challanDate: 'asc' }
          })
        ]);

        if (openingBal !== 0) {
          rawTxns.push({
            date: dealer?.asOfDate ? new Date(dealer.asOfDate) : (dealer?.createdAt || new Date(2026, 0, 1)),
            txnType: 'Opening Balance',
            particular: 'Dealer Opening Balance',
            refNo: 'OB-0001',
            paymentType: '—',
            debit: openingBal > 0 ? openingBal : 0,
            credit: openingBal < 0 ? Math.abs(openingBal) : 0,
            total: Math.abs(openingBal),
          });
        }

        for (const o of orders) {
          rawTxns.push({
            date: o.createdAt,
            txnType: 'POS Sale',
            particular: 'Sale Order ' + (o.invoiceNum || o.id.slice(0, 8).toUpperCase()),
            refNo: o.invoiceNum || o.id.slice(0, 8).toUpperCase(),
            paymentType: o.paymentType || 'CASH',
            debit: o.totalAmount,
            credit: 0,
            total: o.totalAmount
          });
          for (const p of o.payments) {
            rawTxns.push({
              date: p.createdAt,
              txnType: 'Payment-In',
              particular: 'Payment Received ' + (p.paymentNumber || p.transactionRef || ''),
              refNo: p.paymentNumber || p.transactionRef || p.id.slice(0, 8).toUpperCase(),
              paymentType: p.paymentMode || 'CASH',
              debit: 0,
              credit: p.paidAmount,
              total: p.paidAmount
            });
          }
        }

        for (const p of payments) {
          rawTxns.push({
            date: p.createdAt,
            txnType: 'Payment-In',
            particular: 'Direct Payment ' + (p.paymentNumber || p.transactionRef || ''),
            refNo: p.paymentNumber || p.transactionRef || p.id.slice(0, 8).toUpperCase(),
            paymentType: p.paymentMode || 'CASH',
            debit: 0,
            credit: p.paidAmount,
            total: p.paidAmount
          });
        }

        for (const c of challans) {
          rawTxns.push({
            date: c.challanDate,
            txnType: 'Delivery Challan',
            particular: 'Challan ' + (c.challanNumber || ''),
            refNo: c.challanNumber || c.id.slice(0, 8).toUpperCase(),
            paymentType: '—',
            debit: 0,
            credit: 0,
            total: c.totalAmount
          });
        }
      }

      // ── 2. CUSTOMER ──
      else if (partyType === 'CUSTOMER') {
        accountingType = 'RECEIVABLE';
        const customer = await prisma.customer.findUnique({ where: { id: partyId } });
        openingBal = Number(customer?.openingBalance) || 0;

        const [ledgers, orders, payments] = await Promise.all([
          prisma.customerLedger.findMany({
            where: {
              customerId: partyId,
              ...(start || end ? { createdAt: { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) } } : {})
            },
            orderBy: { createdAt: 'asc' }
          }),
          prisma.order.findMany({
            where: {
              customerId: partyId,
              status: { not: 'CANCELLED' },
              ...(start || end ? { createdAt: { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) } } : {})
            },
            include: { payments: { where: { isCancelled: false } } },
            orderBy: { createdAt: 'asc' }
          }),
          prisma.payment.findMany({
            where: {
              entityType: 'CUSTOMER',
              entityId: partyId,
              isCancelled: false,
              status: { in: ['SUCCESS', 'PAID'] },
              ...(start || end ? { createdAt: { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) } } : {})
            },
            orderBy: { createdAt: 'asc' }
          })
        ]);

        if (openingBal !== 0) {
          rawTxns.push({
            date: customer?.asOfDate ? new Date(customer.asOfDate) : (customer?.createdAt || new Date(2026, 0, 1)),
            txnType: 'Opening Balance',
            particular: 'Customer Opening Balance',
            refNo: 'OB-0001',
            paymentType: '—',
            debit: openingBal > 0 ? openingBal : 0,
            credit: openingBal < 0 ? Math.abs(openingBal) : 0,
            total: Math.abs(openingBal)
          });
        }

        if (ledgers.length > 0) {
          // What a reversal reverses may have been posted before this period.
          const reversed = ledgers.filter(l => l.referenceType === 'ADJUSTMENT' && l.referenceId).map(l => l.referenceId!);
          const origins = ledgerOrigins(reversed.length
            ? await prisma.customerLedger.findMany({ where: { customerId: partyId, referenceId: { in: reversed } } })
            : []);
          // The opening balance is already the first row above.
          for (const l of ledgers.filter(l => l.referenceType !== 'OPENING_BALANCE' || openingBal === 0)) {
            rawTxns.push({
              date: l.createdAt,
              txnType: l.referenceType === 'SALE' ? 'POS Sale' : l.referenceType === 'OPENING_BALANCE' ? 'Opening Balance' : l.referenceType === 'ADJUSTMENT' ? 'Reversal' : l.referenceType === 'RETURN' ? 'Sales Return' : 'Payment-In',
              particular: (l as any).description || l.note || (l.referenceType === 'SALE' ? 'Sales Invoice' : 'Customer Payment'),
              refNo: l.referenceId ? l.referenceId.slice(0, 8).toUpperCase() : '—',
              paymentType: l.paymentMode || '—',
              debit: l.type === 'DEBIT' ? l.amount : 0,
              credit: l.type === 'CREDIT' ? l.amount : 0,
              total: l.amount,
              side: ledgerSide(l, 'DEBIT', origins)
            });
          }
        } else {
          for (const o of orders) {
            rawTxns.push({
              date: o.createdAt,
              txnType: 'Sale',
              particular: 'Sales Order ' + (o.invoiceNum || o.id.slice(0, 8).toUpperCase()),
              refNo: o.invoiceNum || o.id.slice(0, 8).toUpperCase(),
              paymentType: o.paymentType || 'CASH',
              debit: o.totalAmount,
              credit: 0,
              total: o.totalAmount
            });
            for (const p of o.payments) {
              rawTxns.push({
                date: p.createdAt,
                txnType: 'Payment-In',
                particular: 'Payment Received',
                refNo: p.paymentNumber || p.transactionRef || p.id.slice(0, 8).toUpperCase(),
                paymentType: p.paymentMode || 'CASH',
                debit: 0,
                credit: p.paidAmount,
                total: p.paidAmount
              });
            }
          }

          for (const p of payments) {
            if (!orders.some(o => o.payments.some(op => op.id === p.id))) {
              rawTxns.push({
                date: p.createdAt,
                txnType: 'Payment-In',
                particular: 'Customer Payment',
                refNo: p.paymentNumber || p.transactionRef || p.id.slice(0, 8).toUpperCase(),
                paymentType: p.paymentMode || 'CASH',
                debit: 0,
                credit: p.paidAmount,
                total: p.paidAmount
              });
            }
          }
        }
      }

      // ── 3. VENDOR ──
      else if (partyType === 'VENDOR') {
        accountingType = 'PAYABLE';
        const vendor = await prisma.vendor.findUnique({ where: { id: partyId } });
        openingBal = Number(vendor?.openingBalance) || 0;

        const [ledgers, invoices, orders, payments] = await Promise.all([
          prisma.vendorLedger.findMany({
            where: {
              vendorId: partyId,
              ...(start || end ? { createdAt: { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) } } : {})
            },
            orderBy: { createdAt: 'asc' }
          }),
          prisma.vendorInvoice.findMany({
            where: {
              vendorId: partyId,
              ...(start || end ? { createdAt: { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) } } : {})
            },
            orderBy: { createdAt: 'asc' }
          }),
          prisma.procurementOrder.findMany({
            where: {
              vendorId: partyId,
              status: { not: 'CANCELLED' },
              ...(start || end ? { createdAt: { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) } } : {})
            },
            orderBy: { createdAt: 'asc' }
          }),
          prisma.payment.findMany({
            where: {
              entityType: 'VENDOR',
              entityId: partyId,
              isCancelled: false,
              status: { in: ['SUCCESS', 'PAID'] },
              ...(start || end ? { createdAt: { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) } } : {})
            },
            orderBy: { createdAt: 'asc' }
          })
        ]);

        if (openingBal !== 0) {
          rawTxns.push({
            date: vendor?.asOfDate ? new Date(vendor.asOfDate) : (vendor?.createdAt || new Date(2026, 0, 1)),
            txnType: 'Opening Balance',
            particular: 'Vendor Opening Balance',
            refNo: 'OB-0001',
            paymentType: '—',
            debit: openingBal < 0 ? Math.abs(openingBal) : 0,
            credit: openingBal > 0 ? openingBal : 0,
            total: Math.abs(openingBal)
          });
        }

        if (ledgers.length > 0) {
          // What a reversal reverses may have been posted before this period.
          const reversed = ledgers.filter(l => l.referenceType === 'ADJUSTMENT' && l.referenceId).map(l => l.referenceId!);
          const origins = ledgerOrigins(reversed.length
            ? await prisma.vendorLedger.findMany({ where: { vendorId: partyId, referenceId: { in: reversed } } })
            : []);
          // The opening balance is already the first row above.
          for (const l of ledgers.filter(l => l.referenceType !== 'OPENING_BALANCE' || openingBal === 0)) {
            const isCredit = l.type === 'CREDIT';
            const isDebit = l.type === 'DEBIT';
            rawTxns.push({
              date: l.createdAt,
              txnType: l.referenceType ? formatReferenceType(l.referenceType) : (isCredit ? 'Purchase Bill' : 'Payment Out'),
              particular: (l as any).description || l.note || (isCredit ? 'Purchase Bill' : 'Vendor Payment'),
              refNo: l.referenceId ? l.referenceId.slice(0, 8).toUpperCase() : '—',
              paymentType: l.paymentMode || '—',
              debit: isDebit ? l.amount : 0,
              credit: isCredit ? l.amount : 0,
              total: l.amount,
              side: ledgerSide(l, 'CREDIT', origins)
            });
          }
        } else {
          // Synthesize from vendor invoices, procurement orders, and payments
          for (const inv of invoices) {
            rawTxns.push({
              date: inv.billDate || inv.createdAt,
              txnType: 'Purchase Bill',
              particular: 'Vendor Bill ' + (inv.invoiceNumber || ''),
              refNo: inv.invoiceNumber || inv.id.slice(0, 8).toUpperCase(),
              paymentType: inv.paymentType || 'CASH',
              debit: 0,
              credit: Number(inv.amount) || 0,
              total: Number(inv.amount) || 0
            });
          }

          // POs without invoice
          for (const po of orders) {
            if (!invoices.some(inv => inv.poId === po.id)) {
              rawTxns.push({
                date: po.createdAt,
                txnType: 'Purchase Order',
                particular: 'PO ' + (po.poNumber || ''),
                refNo: po.poNumber || po.id.slice(0, 8).toUpperCase(),
                paymentType: 'CASH',
                debit: 0,
                credit: Number(po.totalAmount) || 0,
                total: Number(po.totalAmount) || 0
              });
            }
          }

          for (const pay of payments) {
            rawTxns.push({
              date: pay.createdAt,
              txnType: 'Payment Out',
              particular: pay.transactionRef || ('Payment for ' + (pay.linkedDocId || 'Bill')),
              refNo: pay.paymentNumber || pay.id.slice(0, 8).toUpperCase(),
              paymentType: pay.paymentMode || 'CASH',
              debit: Number(pay.paidAmount) || 0,
              credit: 0,
              total: Number(pay.paidAmount) || 0
            });
          }
        }
      }

      // ── 4. FRANCHISE ──
      else if (partyType === 'FRANCHISE') {
        accountingType = 'RECEIVABLE';
        const [orders, payments] = await Promise.all([
          prisma.order.findMany({
            where: {
              partyType: 'FRANCHISE',
              partyId,
              status: { not: 'CANCELLED' },
              ...(start || end ? { createdAt: { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) } } : {})
            },
            orderBy: { createdAt: 'asc' }
          }),
          prisma.payment.findMany({
            where: {
              entityType: 'FRANCHISE',
              entityId: partyId,
              isCancelled: false,
              status: { in: ['SUCCESS', 'PAID'] },
              ...(start || end ? { createdAt: { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) } } : {})
            },
            orderBy: { createdAt: 'asc' }
          })
        ]);

        for (const o of orders) {
          rawTxns.push({
            date: o.createdAt,
            txnType: 'Franchise Order',
            particular: 'Franchise Order ' + (o.invoiceNum || o.id.slice(0, 8).toUpperCase()),
            refNo: o.invoiceNum || o.id.slice(0, 8).toUpperCase(),
            paymentType: o.paymentType || 'CASH',
            debit: o.totalAmount,
            credit: 0,
            total: o.totalAmount
          });
        }

        for (const p of payments) {
          rawTxns.push({
            date: p.createdAt,
            txnType: 'Payment-In',
            particular: p.transactionRef || 'Franchise Receipt',
            refNo: p.paymentNumber || p.transactionRef || p.id.slice(0, 8).toUpperCase(),
            paymentType: p.paymentMode || 'UPI',
            debit: 0,
            credit: p.paidAmount,
            total: p.paidAmount
          });
        }
      }
    } else {
      // If no party selected, aggregate from all recent transactions across the system
      const [vendorInvoices, vendorPayments, posOrders, posPayments] = await Promise.all([
        prisma.vendorInvoice.findMany({
          where: { vendor: vendorsOfBooks, ...(start || end ? { createdAt: { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) } } : {}) },
          include: { vendor: true },
          take: 50,
          orderBy: { createdAt: 'desc' }
        }),
        prisma.payment.findMany({
          where: {
            isCancelled: false,
            status: { in: ['SUCCESS', 'PAID'] },
            ...(franchiseId ? { OR: [{ order: { franchiseId } }, { allocations: { some: { invoice: { order: { franchiseId } } } } }, { orderId: null, account: { franchiseId } }] } : {}),
            ...(start || end ? { createdAt: { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) } } : {})
          },
          take: 50,
          orderBy: { createdAt: 'desc' }
        }),
        prisma.order.findMany({
          where: {
            status: { not: 'CANCELLED' },
            ...(franchiseId ? { franchiseId } : {}),
            ...(start || end ? { createdAt: { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) } } : {})
          },
          take: 50,
          orderBy: { createdAt: 'desc' }
        }),
        prisma.procurementOrder.findMany({
          where: {
            status: { not: 'CANCELLED' },
            vendor: vendorsOfBooks,
            ...(start || end ? { createdAt: { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) } } : {})
          },
          include: { vendor: true },
          take: 50,
          orderBy: { createdAt: 'desc' }
        })
      ]);

      for (const vi of vendorInvoices) {
        rawTxns.push({
          date: vi.billDate || vi.createdAt,
          txnType: 'Purchase Bill',
          particular: (vi.vendor?.name ? vi.vendor.name + ' - ' : '') + 'Bill ' + (vi.invoiceNumber || ''),
          refNo: vi.invoiceNumber || vi.id.slice(0, 8).toUpperCase(),
          paymentType: vi.paymentType || 'CASH',
          debit: 0,
          credit: Number(vi.amount) || 0,
          total: Number(vi.amount) || 0,
          partyName: vi.vendor?.name || 'Vendor',
          partyType: 'VENDOR'
        });
      }

      for (const p of vendorPayments) {
        const isVendor = p.entityType === 'VENDOR';
        rawTxns.push({
          date: p.createdAt,
          txnType: isVendor ? 'Payment Out' : 'Payment-In',
          particular: p.transactionRef || (isVendor ? 'Vendor Payment' : 'Customer/Franchise Receipt'),
          refNo: p.paymentNumber || p.id.slice(0, 8).toUpperCase(),
          paymentType: p.paymentMode || 'CASH',
          debit: isVendor ? p.paidAmount : 0,
          credit: isVendor ? 0 : p.paidAmount,
          total: p.paidAmount,
          partyName: p.entityType || 'Party',
          partyType: p.entityType || undefined
        });
      }

      for (const o of posOrders) {
        rawTxns.push({
          date: o.createdAt,
          txnType: o.partyType === 'FRANCHISE' ? 'Franchise Order' : 'POS Sale',
          particular: (o.partyType || 'Customer') + ' - ' + (o.invoiceNum || o.id.slice(0, 8).toUpperCase()),
          refNo: o.invoiceNum || o.id.slice(0, 8).toUpperCase(),
          paymentType: o.paymentType || 'CASH',
          debit: o.totalAmount,
          credit: 0,
          total: o.totalAmount,
          partyName: o.partyType || 'Customer',
          partyType: o.partyType || 'CUSTOMER'
        });
      }
    }

    rawTxns.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

    let totalSale = 0;
    let totalPurchase = 0;
    let totalMoneyIn = 0;
    let totalMoneyOut = 0;
    // The opening balance is the first transaction, so the total starts at zero.
    let runningBalance = 0;

    const transactions = rawTxns.map(t => {
      if (accountingType === 'RECEIVABLE') {
        // A refund or a reversed receipt comes off the money in, not onto sales.
        if (t.side === 'SETTLED') totalMoneyIn += t.credit - t.debit;
        else if (t.side === 'BILLED') totalSale += t.debit - t.credit;
        else {
          totalSale += t.debit;
          totalMoneyIn += t.credit;
        }
        runningBalance += t.debit - t.credit;
      } else {
        if (t.side === 'SETTLED') totalMoneyOut += t.debit - t.credit;
        else if (t.side === 'BILLED') totalPurchase += t.credit - t.debit;
        else {
          totalPurchase += t.credit;
          totalMoneyOut += t.debit;
        }
        runningBalance += t.credit - t.debit;
      }

      return {
        date: new Date(t.date).toISOString().split('T')[0],
        particular: t.particular || t.txnType || 'Transaction',
        voucherNo: t.refNo || '—',
        txnType: t.txnType,
        refNo: t.refNo,
        paymentType: t.paymentType || '—',
        total: t.total,
        debit: t.debit,
        credit: t.credit,
        receivedPaid: t.credit > 0 ? t.credit : t.debit,
        txnBalance: t.total,
        balance: runningBalance,
        runningBalance: runningBalance,
        receivableBalance: runningBalance >= 0 ? runningBalance : 0,
        payableBalance: runningBalance < 0 ? Math.abs(runningBalance) : 0,
        partyName: t.partyName || resolvedParty?.name || 'Party',
        partyType: t.partyType || resolvedParty?.partyType || 'CUSTOMER'
      };
    });

    return {
      customers: combinedParties,
      partyType: resolvedParty?.partyType || 'CUSTOMER',
      partyName: resolvedParty?.name || 'All Parties',
      accountingType,
      openingBalance: openingBal,
      closingBalance: runningBalance,
      transactions,
      summary: {
        totalSale,
        totalPurchase,
        totalExpense: 0,
        totalMoneyIn,
        totalMoneyOut,
        totalReceivable: runningBalance >= 0 ? runningBalance : 0,
        totalPayable: runningBalance < 0 ? Math.abs(runningBalance) : 0,
        openingBalance: openingBal,
        closingBalance: runningBalance
      }
    };
  }

  static async getPartyProfitLoss(filters: {
    franchiseId?: string;
    startDate?: Date;
    endDate?: Date;
    search?: string;
  }) {
    const { franchiseId, startDate, endDate, search } = filters;
    const { start, end } = parseInclusiveDates(startDate, endDate);
    const dateRange = { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) };

    // Same "final sale" definition already used elsewhere in this report (one
    // economic sale = one Order = one revenue contribution, no double counting
    // across Quotation/Proforma/SalesOrder/Invoice for the same sale).
    const orders = await prisma.order.findMany({
      where: finalSaleWhere({ franchiseId, createdAt: dateRange }),
      include: {
        customer: true,
        orderItems: { include: { product: { include: { recipe: { include: { recipeItems: { include: { inventoryItem: true } } } } } } } }
      }
    });

    // Same InventoryItem-by-SKU cost source and scoping the authoritative
    // getProfitAndLoss uses (see resolveOrderItemCost) — reused, not duplicated.
    const inventoryItems = await prisma.inventoryItem.findMany({
      where: franchiseId ? { franchiseId } : {}
    });
    const invItemMap = new Map(inventoryItems.map(i => [i.sku, i]));

    type Bucket = {
      partyType: ResolvedPartyType; partyId: string | null; partyName: string; phoneNo: string;
      totalSales: number; totalCost: number; costUnavailable: boolean;
    };

    const buckets = new Map<string, Bucket>();

    for (const order of orders) {
      const resolved = resolveOrderParty(order);
      if (!buckets.has(resolved.key)) {
        buckets.set(resolved.key, { partyType: resolved.partyType, partyId: resolved.partyId, partyName: resolved.partyName, phoneNo: resolved.phoneNo, totalSales: 0, totalCost: 0, costUnavailable: false });
      }
      const bucket = buckets.get(resolved.key)!;

      // Tax-exclusive net sales revenue — same basis as getProfitAndLoss.
      bucket.totalSales += order.totalAmount - (order.taxAmount || 0);

      for (const item of order.orderItems) {
        const { cost, source } = resolveOrderItemCost(item, invItemMap);
        bucket.totalCost += cost;
        if (source === 'UNAVAILABLE') bucket.costUnavailable = true;
      }
    }

    // Sales-return netting, reusing the exact fields the authoritative P&L nets
    // with (ReturnItem.taxableValue for revenue, .costReversal for COGS,
    // APPROVED/COMPLETED only, the return's own createdAt) — but per resolved
    // party instead of one company-wide total, so a fully-returned sale nets
    // to zero for the party it belongs to instead of continuing to inflate it.
    const returns = await prisma.returnOrder.findMany({
      where: { status: { in: ['APPROVED', 'COMPLETED'] }, createdAt: dateRange },
      include: {
        items: true,
        customer: true,
        // SalesOrder carries no franchiseId at all, so it can't contribute an
        // operating-franchise for scoping; a return linked only to one (no
        // posOrder, no direct customerId/dealerId/franchiseId) is counted
        // unconditionally below rather than silently dropped.
        posOrder: { select: { franchiseId: true, partyType: true, partyId: true, customerId: true, customerName: true, customer: true } }
      }
    });

    for (const ret of returns) {
      const { resolved, operatingFranchiseId } = resolveReturnParty(ret);

      if (franchiseId && operatingFranchiseId && operatingFranchiseId !== franchiseId) continue;

      const bucket = buckets.get(resolved.key);
      if (!bucket) continue; // return for a party with no sale-side row in this period — nothing to net against

      for (const item of ret.items) {
        bucket.totalSales -= (item.taxableValue || 0);
        bucket.totalCost -= (item.costReversal || 0);
      }
    }

    await batchResolvePartyNames(buckets.values());

    let reportRows = Array.from(buckets.values())
      .map(b => {
        const totalSales = roundCents(b.totalSales);
        const totalCost = roundCents(b.totalCost);
        const profit = roundCents(b.totalSales - b.totalCost);
        const margin = totalSales !== 0 ? roundCents((profit / totalSales) * 100) : null;
        return {
          partyId: b.partyId, partyType: b.partyType, partyName: b.partyName, phoneNo: b.phoneNo,
          totalSales, totalCost, profit, margin, costUnavailable: b.costUnavailable
        };
      })
      // Drop buckets with no real financial activity left (e.g. a walk-in sale
      // fully reversed by a return nets to exactly zero on both sides) — never
      // hides a party with genuine nonzero figures, including a net loss.
      .filter(r => r.totalSales !== 0 || r.totalCost !== 0);

    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      reportRows = reportRows.filter(r => r.partyName.toLowerCase().includes(q) || r.partyType.toLowerCase().includes(q));
    }

    return reportRows;
  }

  static async getPartyReportByItem(filters: {
    franchiseId?: string;
    startDate?: Date;
    endDate?: Date;
    search?: string;
  }) {
    const { franchiseId, startDate, endDate, search } = filters;
    const { start, end } = parseInclusiveDates(startDate, endDate);
    
    // Using buildCreatedAtFilter for sales, and buildBillDateFilter for purchases
    const dateRange = buildCreatedAtFilter(start, end).createdAt || {};
    const billDateFilter = buildBillDateFilter(start, end);

    type ReportRow = {
      partyType: ResolvedPartyType;
      partyId: string | null;
      partyName: string;
      itemId: string;
      itemName: string;
      saleQuantity: number;
      saleAmount: number;
      purchaseQuantity: number;
      purchaseAmount: number;
    };

    const rowMap = new Map<string, ReportRow>();

    const getRow = (party: ReturnType<typeof resolveOrderParty> | ReturnType<typeof resolveVendorParty>, itemId: string, itemName: string) => {
      const key = `${party.partyType}:${party.partyId}:${itemId}`;
      if (!rowMap.has(key)) {
        rowMap.set(key, {
          partyType: party.partyType,
          partyId: party.partyId,
          partyName: party.partyName,
          itemId,
          itemName,
          saleQuantity: 0,
          saleAmount: 0,
          purchaseQuantity: 0,
          purchaseAmount: 0
        });
      }
      return rowMap.get(key)!;
    };

    // 1. SALES
    const orders = await prisma.order.findMany({
      where: finalSaleWhere({ franchiseId, createdAt: dateRange }),
      include: { customer: true, orderItems: { include: { product: { select: { name: true, sku: true } } } } }
    });

    for (const order of orders) {
      const resolved = resolveOrderParty(order);
      for (const item of order.orderItems) {
        if (!item.product) continue; // Skip unknown products
        
        // discountAmount has precedence, otherwise calculate from pct
        const discountAmount = (item as any).discountAmount ?? (item.price * item.quantity * ((item.discountPct || 0) / 100));
        const itemAmount = (item.price * item.quantity) - discountAmount;
        
        const row = getRow(resolved, item.product.sku || item.productId, item.product.name);
        row.saleQuantity += item.quantity;
        row.saleAmount += itemAmount;
      }
    }

    // 2. PURCHASES
    // Fetch authoritative VendorInvoices tied to GRNs
    const invoices = await prisma.vendorInvoice.findMany({
      where: {
        status: { in: ['PAID', 'PENDING'] },
        ...(franchiseId ? { procurementOrder: (await gstBooks(franchiseId)).orders } : {}),
        ...billDateFilter
      },
      include: { 
        vendor: true, 
        grn: { include: { items: { include: { inventoryItem: true } } } },
        procurementOrder: { include: { poItems: { include: { inventoryItem: true } } } }
      }
    });

    for (const inv of invoices) {
      const resolved = resolveVendorParty(inv.vendorId, inv.vendor.name);
      
      // If linked to GRN, use actual received inventory
      if (inv.grn && inv.grn.items) {
        // Calculate total GRN value to prorate invoice-level charges/discounts
        let rawGrnValue = 0;
        inv.grn.items.forEach(i => { rawGrnValue += (i.price * i.acceptedQty); });

        // The authoritative invoice amount is inv.subtotal (or inv.amount for tax-inc).
        // Using subtotal for tax-exclusive comparison.
        const invoiceSubtotal = inv.subtotal || inv.amount;
        
        for (const item of inv.grn.items) {
          if (!item.inventoryItem) continue;
          const itemRawValue = item.price * item.acceptedQty;
          
          // Prorate the final invoice value for this item
          const proratedAmount = rawGrnValue > 0 ? (itemRawValue / rawGrnValue) * invoiceSubtotal : 0;

          const row = getRow(resolved, item.inventoryItem.id, item.inventoryItem.name);
          row.purchaseQuantity += item.acceptedQty;
          row.purchaseAmount += proratedAmount;
        }
      } else if (inv.procurementOrder && inv.procurementOrder.poItems) {
        // Fallback to PO items if no GRN attached directly to invoice
        let rawPoValue = 0;
        inv.procurementOrder.poItems.forEach(i => { rawPoValue += (i.price * i.quantity); });
        const invoiceSubtotal = inv.subtotal || inv.amount;

        for (const item of inv.procurementOrder.poItems) {
          if (!item.inventoryItem) continue;
          const itemRawValue = item.price * item.quantity;
          const proratedAmount = rawPoValue > 0 ? (itemRawValue / rawPoValue) * invoiceSubtotal : 0;
          
          const row = getRow(resolved, item.inventoryItem.id, item.inventoryItem.name);
          row.purchaseQuantity += item.quantity;
          row.purchaseAmount += proratedAmount;
        }
      }
    }

    const rows = Array.from(rowMap.values());

    // Batch-resolve Dealer/Franchise display names
    await batchResolvePartyNames(rows as any);

    let reportRows = rows.map(r => ({
      ...r,
      saleAmount: roundCents(r.saleAmount),
      purchaseAmount: roundCents(r.purchaseAmount)
    }));

    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      reportRows = reportRows.filter(r => r.partyName.toLowerCase().includes(q) || r.itemName.toLowerCase().includes(q));
    }

    return reportRows;
  }

  static async getSalePurchaseByParty(filters: {
    franchiseId?: string;
    startDate?: Date;
    endDate?: Date;
    search?: string;
  }) {
    const { franchiseId, startDate, endDate, search } = filters;
    const { start, end } = parseInclusiveDates(startDate, endDate);
    const dateRange = { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) };

    type Bucket = { partyType: ResolvedPartyType; partyId: string | null; partyName: string; phoneNo: string; totalSale: number; totalPurchase: number };
    const buckets = new Map<string, Bucket>();

    // Sales — same authoritative id+type party resolution and tax-exclusive
    // basis as Party Wise P&L, so the two reports reconcile with each other.
    const orders = await prisma.order.findMany({
      where: finalSaleWhere({ franchiseId, createdAt: dateRange }),
      include: { customer: true }
    });

    for (const order of orders) {
      const resolved = resolveOrderParty(order);
      if (!buckets.has(resolved.key)) {
        buckets.set(resolved.key, { partyType: resolved.partyType, partyId: resolved.partyId, partyName: resolved.partyName, phoneNo: resolved.phoneNo, totalSale: 0, totalPurchase: 0 });
      }
      buckets.get(resolved.key)!.totalSale += order.totalAmount - (order.taxAmount || 0);
    }

    // Sales-return netting — same fields/status/period semantics Party Wise
    // P&L nets with (ReturnItem.taxableValue, APPROVED/COMPLETED only, the
    // return's own createdAt), per resolved party. (Vendor-side purchase
    // returns use a separate PurchaseReturn model and are not netted here —
    // out of scope for this pass.)
    const returns = await prisma.returnOrder.findMany({
      where: { status: { in: ['APPROVED', 'COMPLETED'] }, createdAt: dateRange },
      include: {
        items: true,
        customer: true,
        posOrder: { select: { franchiseId: true, partyType: true, partyId: true, customerId: true, customerName: true, customer: true } }
      }
    });
    for (const ret of returns) {
      const { resolved, operatingFranchiseId } = resolveReturnParty(ret);
      if (franchiseId && operatingFranchiseId && operatingFranchiseId !== franchiseId) continue;
      const bucket = buckets.get(resolved.key);
      if (!bucket) continue;
      for (const item of ret.items) {
        bucket.totalSale -= (item.taxableValue || 0);
      }
    }

    // Purchases — the actually recognized liability (VendorInvoice,
    // GRN-actual-price-derived), keyed by vendor.id — never vendor.name,
    // which is exactly what previously let a vendor's entire purchase total
    // merge onto an unrelated Customer/Franchise/Dealer row sharing that
    // vendor's name (e.g. two real records both named "ak"). Bill-level,
    // keyed by its own billDate (see buildBillDateFilter) since
    // ProcurementOrder has no billDate field of its own; same source/
    // rationale as getProfitAndLoss/getTrialBalanceReport's Purchase line. A
    // PO with no invoice yet (nothing received/billed) correctly contributes
    // nothing.
    const invoices = await prisma.vendorInvoice.findMany({
      where: {
        procurementOrder: { ...(await booksWhere(franchiseId)), status: { not: 'CANCELLED' } },
        ...buildBillDateFilter(startDate, endDate)
      },
      include: { procurementOrder: { include: { vendor: true } } }
    });

    for (const inv of invoices) {
      const vendor = inv.procurementOrder?.vendor;
      if (!vendor) continue;
      const resolved = resolveVendorParty(vendor.id, vendor.name);
      if (!buckets.has(resolved.key)) {
        buckets.set(resolved.key, { partyType: resolved.partyType, partyId: resolved.partyId, partyName: resolved.partyName, phoneNo: resolved.phoneNo, totalSale: 0, totalPurchase: 0 });
      }
      buckets.get(resolved.key)!.totalPurchase += (inv.amount || 0);
    }

    await batchResolvePartyNames(buckets.values());

    let reportRows = Array.from(buckets.values())
      .map(b => ({
        partyId: b.partyId, partyType: b.partyType, partyName: b.partyName,
        totalSale: roundCents(b.totalSale), totalPurchase: roundCents(b.totalPurchase),
        net: roundCents(b.totalSale - b.totalPurchase)
      }))
      .filter(r => r.totalSale !== 0 || r.totalPurchase !== 0);

    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      reportRows = reportRows.filter(r => r.partyName.toLowerCase().includes(q) || r.partyType.toLowerCase().includes(q));
    }

    return reportRows;
  }

  static async getLoans(filters: { franchiseId: string }) {
    return prisma.loanAccount.findMany({
      where: { franchiseId: filters.franchiseId },
      orderBy: { createdAt: 'desc' }
    });
  }

  static async addLoanAccount(data: {
    franchiseId: string;
    accountName: string;
    accountNumber?: string;
    lenderName?: string;
    loanType: string;
    principalAmount: number;
    interestRate: number;
    loanDate: Date;
  }) {
    const { franchiseId, accountName, accountNumber, lenderName, loanType, principalAmount, interestRate, loanDate } = data;

    // Create Loan Account
    const loan = await prisma.loanAccount.create({
      data: {
        franchiseId,
        accountName,
        accountNumber,
        lenderName,
        loanType: loanType || "RECEIVED",
        principalAmount,
        interestRate,
        loanDate: loanDate || new Date(),
        outstandingBalance: principalAmount,
        principalPaid: 0,
        interestPaid: 0
      }
    });

    // Create initial transaction: DISBURSEMENT
    await prisma.loanTransaction.create({
      data: {
        loanAccountId: loan.id,
        date: loanDate || new Date(),
        type: "DISBURSEMENT",
        amount: principalAmount,
        endingBalance: principalAmount,
        note: "Initial Loan Disbursement"
      }
    });

    return loan;
  }

  static async getLoanStatement(filters: {
    franchiseId: string;
    loanAccountId?: string;
    startDate?: Date;
    endDate?: Date;
  }) {
    const { franchiseId, loanAccountId, startDate, endDate } = filters;

    // Fetch all loan accounts for dropdown
    const loansList = await prisma.loanAccount.findMany({
      where: { franchiseId },
      select: { id: true, accountName: true, loanType: true }
    });

    if (!loanAccountId) {
      return {
        loans: loansList,
        transactions: [],
        summary: {
          openingBalance: 0,
          balanceDue: 0,
          totalPrincipalPaid: 0,
          totalInterestPaid: 0
        }
      };
    }

    // Fetch specific loan account
    const loanAccount = await prisma.loanAccount.findFirst({
      where: { id: loanAccountId, franchiseId }
    });

    if (!loanAccount) {
      throw new Error("Loan Account not found");
    }

    // Fetch transactions
    const txns = await prisma.loanTransaction.findMany({
      where: {
        loanAccountId,
        date: {
          ...(startDate ? { gte: startDate } : {}),
          ...(endDate ? { lte: endDate } : {})
        }
      },
      orderBy: { date: 'asc' }
    });

    // Compute transactions within filter
    const transactions = txns.map(t => ({
      id: t.id,
      date: t.date.toISOString().split('T')[0],
      type: t.type,
      amount: t.amount,
      endingBalance: t.endingBalance,
      note: t.note
    }));

    return {
      loans: loansList,
      loanAccount,
      transactions,
      summary: {
        openingBalance: loanAccount.principalAmount,
        balanceDue: loanAccount.outstandingBalance,
        totalPrincipalPaid: loanAccount.principalPaid,
        totalInterestPaid: loanAccount.interestPaid
      }
    };
  }

  static async addLoanTransaction(data: {
    franchiseId: string;
    loanAccountId: string;
    type: string;
    amount: number;
    date: Date;
    note?: string;
  }) {
    const { franchiseId, loanAccountId, type, amount, date, note } = data;

    // Fetch loan account
    const loan = await prisma.loanAccount.findFirst({
      where: { id: loanAccountId, franchiseId }
    });

    if (!loan) {
      throw new Error("Loan Account not found");
    }

    let newOutstandingBalance = loan.outstandingBalance;
    let newPrincipalPaid = loan.principalPaid;
    let newInterestPaid = loan.interestPaid;

    if (type === "PRINCIPAL_PAID") {
      newOutstandingBalance = Math.max(0, loan.outstandingBalance - amount);
      newPrincipalPaid += amount;
    } else if (type === "INTEREST_CHARGED") {
      newOutstandingBalance += amount;
    } else if (type === "INTEREST_PAID") {
      newInterestPaid += amount;
    } else {
      throw new Error("Invalid transaction type. Expected PRINCIPAL_PAID, INTEREST_CHARGED, or INTEREST_PAID.");
    }

    // Update Loan Account
    const updatedLoan = await prisma.loanAccount.update({
      where: { id: loanAccountId },
      data: {
        outstandingBalance: newOutstandingBalance,
        principalPaid: newPrincipalPaid,
        interestPaid: newInterestPaid
      }
    });

    // Create Loan Transaction
    const txn = await prisma.loanTransaction.create({
      data: {
        loanAccountId,
        date: date || new Date(),
        type,
        amount,
        endingBalance: newOutstandingBalance,
        note
      }
    });

    return { loan: updatedLoan, transaction: txn };
  }

  // ─── Item / Stock Reports ───────────────────────────────────────────────────

  static async getStockSummaryData(
    franchiseId?: string,
    filters?: { category?: string; startDate?: Date; endDate?: Date }
  ) {
    const { category, endDate } = filters || {};
    const inclusiveEndDate = endDate ? new Date(endDate) : undefined;
    if (inclusiveEndDate) inclusiveEndDate.setHours(23, 59, 59, 999);

    // Reuse the authoritative inventory helper which accurately calculates
    // currentStock (physical stock), transferableStock (saleable/available),
    // and correctly scopes reservations and quarantines, respecting asOfDate.
    const inventory = await (await import('../inventory/inventory.service')).InventoryService.getInventory(
      franchiseId,
      false, // includeInactive
      undefined, // excludeCategories
      category && category !== 'ALL' ? (category as ItemCategory) : undefined,
      inclusiveEndDate ? inclusiveEndDate.toISOString() : undefined
    );

    const data = inventory.map(item => {
      const salePrice = Number(item.customerPrice || item.basePrice || item.franchisePrice || 0);
      const purchasePrice = Number(item.costPrice || 0);

      // InventoryService.getInventory natively computes physical stock as currentStock
      // and saleable stock as transferableStock.
      const stockQty = item.currentStock;
      const availableQty = item.transferableStock;
      const reservedQty = Math.max(0, stockQty - availableQty); // Derive reserved/blocked difference

      const qtyForSale = availableQty;
      const stockValue = stockQty > 0 ? stockQty * purchasePrice : 0;

      return {
        id: item.id,
        itemName: item.name,
        name: item.name,
        sku: item.sku,
        category: item.category,
        unit: item.unit,
        salePrice,
        sellingPrice: salePrice,
        purchasePrice,
        costPrice: purchasePrice,
        stockQty,
        currentStock: stockQty,
        availableQty,
        availableStock: availableQty,
        qtyForSale,
        reservedQty,
        reservedStock: reservedQty,
        stockValue,
        minimumStock: item.minimumStock || 10,
        status: item.status
      };
    });

    return data;
  }

  static async getLowStockSummaryData(franchiseId: string) {
    // Reuse authoritative inventory helper for consistent stock value
    const inventory = await (await import('../inventory/inventory.service')).InventoryService.getInventory(
      franchiseId,
      false, // includeInactive
      undefined, // excludeCategories
      undefined, // category
      undefined // asOfDate
    );

    const data = inventory
      .map(item => {
        const stockQty = Number(item.currentStock || 0);
        const minStock = Number(item.minimumStock || 0);
        const shortfall = Math.max(0, minStock - stockQty);
        
        let status = 'SAFE';
        if (minStock > 0 && stockQty < minStock) {
          status = stockQty <= 0 ? 'OUT_OF_STOCK' : 'LOW';
        }

        return {
          id: item.id,
          name: item.name,
          itemName: item.name,
          sku: item.sku,
          category: (item as any).effectiveCategory || (item as any).productCategory || item.category,
          unit: item.unit,
          currentStock: stockQty,
          stockQty,
          minimumStock: minStock,
          minStock,
          shortfall,
          status,
          stockValue: stockQty > 0 ? stockQty * (item.costPrice || 0) : 0
        };
      })
      .filter(item => item.minimumStock > 0 && item.currentStock < item.minimumStock);

    return data;
  }

  static async getItemWiseProfitLoss(franchiseId?: string, startDate?: string | Date, endDate?: string | Date) {
    const { start, end } = parseInclusiveDates(startDate, endDate);
    const dateFilter = (start || end) ? {
      createdAt: {
        ...(start ? { gte: start } : {}),
        ...(end ? { lte: end } : {})
      }
    } : {};

    const productionDateFilter = (start || end) ? {
      producedAt: {
        ...(start ? { gte: start } : {}),
        ...(end ? { lte: end } : {})
      }
    } : {};

    const [orders, returnOrders, procurementOrders, purchaseReturns, inventoryItems, products, stockMovements, productions] = await Promise.all([
      prisma.order.findMany({
        where: {
          ...(franchiseId ? { franchiseId } : {}),
          status: { notIn: ['CANCELLED'] },
          ...dateFilter
        },
        include: {
          orderItems: {
            include: {
              product: {
                include: {
                  recipe: {
                    include: {
                      recipeItems: {
                        include: { inventoryItem: true }
                      }
                    }
                  }
                }
              }
            }
          }
        },
        orderBy: { createdAt: 'desc' }
      }),
      prisma.returnOrder.findMany({
        where: {
          ...(franchiseId ? { franchiseId } : {}),
          // Same returns as the Profit & Loss: one still waiting for approval has not come back.
          status: { in: ['APPROVED', 'COMPLETED'] },
          ...dateFilter
        },
        include: {
          items: true
        }
      }),
      prisma.procurementOrder.findMany({
        where: {
          ...(franchiseId ? { franchiseId } : {}),
          status: { notIn: ['CANCELLED'] },
          ...dateFilter
        },
        include: {
          poItems: {
            include: { inventoryItem: true }
          },
          // Actual purchase value/cost must come from what was actually
          // received (GoodsReceiptItem.price), not the PO's ordered
          // commitment (ProcurementOrderItem.price) — GRN approval can
          // override the unit price. poItems above is kept only to look up
          // each material's GST rate (not stored on GoodsReceiptItem).
          goodsReceipts: {
            where: { status: 'COMPLETED' },
            include: { items: { include: { inventoryItem: true } } }
          }
        }
      }),
      prisma.purchaseReturn.findMany({
        where: {
          ...(franchiseId ? { vendor: (await gstBooks(franchiseId)).vendors } : {}),
          status: { notIn: ['REJECTED'] },
          ...dateFilter
        },
        include: {
          items: true
        }
      }),
      prisma.inventoryItem.findMany({
        where: franchiseId ? await scopeWhere(prisma, franchiseId) : {}
      }),
      prisma.product.findMany(),
      prisma.stockMovement.findMany({
        where: end ? { createdAt: { lte: end } } : {},
        select: { itemId: true, quantity: true, baseQty: true, createdAt: true, unitCost: true }
      }),
      prisma.production.findMany({
        where: {
          ...(franchiseId ? { franchiseId } : {}),
          status: { notIn: ['CANCELLED'] },
          ...productionDateFilter
        },
        include: {
          recipe: {
            include: { product: true }
          },
          items: {
            include: { inventoryItem: true }
          }
        }
      })
    ]);

    // Compute opening and closing stock quantities
    const openingStockQtyMap = new Map<string, number>();
    const closingStockQtyMap = new Map<string, number>();

    for (const m of stockMovements) {
      const val = m.baseQty !== null && m.baseQty !== undefined ? m.baseQty : m.quantity;
      if (start && m.createdAt < start) {
        openingStockQtyMap.set(m.itemId, (openingStockQtyMap.get(m.itemId) || 0) + val);
      }
      closingStockQtyMap.set(m.itemId, (closingStockQtyMap.get(m.itemId) || 0) + val);
    }

    const itemMap: Record<string, {
      itemName: string;
      sale: number;
      saleReturn: number;
      purchase: number;
      purchaseReturn: number;
      openingStock: number;
      closingStock: number;
      taxReceivable: number;
      taxPayable: number;
      mfgCost: number;
      consumptionCost: number;
      costOfSales: number;
      netProfitLoss: number;
      quantitySold: number;
      quantityPurchased: number;
    }> = {};

    const getOrCreate = (rawName: string) => {
      const trimmed = (rawName || 'Unknown Item').trim() || 'Unknown Item';
      const key = trimmed.toLowerCase();
      if (!itemMap[key]) {
        itemMap[key] = {
          itemName: trimmed,
          sale: 0,
          saleReturn: 0,
          purchase: 0,
          purchaseReturn: 0,
          openingStock: 0,
          closingStock: 0,
          taxReceivable: 0,
          taxPayable: 0,
          mfgCost: 0,
          consumptionCost: 0,
          costOfSales: 0,
          netProfitLoss: 0,
          quantitySold: 0,
          quantityPurchased: 0
        };
      }
      return itemMap[key];
    };

    // 1. Process Inventory Items (for opening and closing stock)
    for (const item of inventoryItems) {
      const cost = Number(item.costPrice || item.basePrice || 0);

      const opQty = openingStockQtyMap.get(item.id) ?? 0;
      const clQty = closingStockQtyMap.has(item.id)
        ? (closingStockQtyMap.get(item.id) ?? 0)
        : (end ? 0 : (item.currentStock || 0));

      const opVal = Number((opQty > 0 ? opQty * cost : 0).toFixed(2));
      const clVal = Number((clQty > 0 ? clQty * cost : 0).toFixed(2));

      if (opVal > 0 || clVal > 0) {
        const entry = getOrCreate(item.name);
        entry.openingStock += opVal;
        entry.closingStock += clVal;
      }
    }

    // 2. Process Sales (Orders), at the same cost as the Profit & Loss
    const invItemMap = new Map(inventoryItems.map(i => [i.sku, i]));
    for (const order of orders) {
      for (const item of order.orderItems) {
        const name = item.product?.name || 'Unknown Item';
        const entry = getOrCreate(name);
        const qty = Number(item.quantity || 0);
        const lineTotal = Number(item.totalAmount ?? ((item.price || 0) * qty));
        const tax = Number(item.taxAmount || 0);

        entry.sale += lineTotal;
        entry.taxPayable += tax;
        entry.quantitySold += qty;
        entry.costOfSales += resolveOrderItemCost(item, invItemMap).cost;

        // Recipe-based raw material consumption tracking
        if (item.product?.recipe && item.product.recipe.recipeItems?.length) {
          const scalar = qty / (item.product.recipe.yieldQty || 1);
          for (const ri of item.product.recipe.recipeItems) {
            const rawCost = ri.inventoryItem?.costPrice || ri.inventoryItem?.basePrice || 0;
            const consumedVal = ri.quantityRequired * scalar * rawCost;
            entry.consumptionCost += Number(consumedVal.toFixed(2));
          }
        }
      }
    }

    // 3. Process Sale Returns / Credit Notes
    for (const ret of returnOrders) {
      for (const item of ret.items) {
        const entry = getOrCreate(item.productName || 'Unknown Item');
        const amt = Number(item.totalAmount ?? ((item.quantity || 0) * (item.rate || 0)));
        entry.saleReturn += amt;
        entry.costOfSales -= item.costReversal || 0;
      }
    }

    // 4. Process Purchases — actual received value from completed GRNs
    // (GoodsReceiptItem.price/acceptedQty), not the PO's ordered
    // commitment (ProcurementOrderItem.price/quantity). An un-received PO
    // contributes nothing here, which is correct: nothing was actually
    // purchased/incurred yet.
    for (const po of procurementOrders) {
      for (const grn of po.goodsReceipts || []) {
        for (const item of grn.items) {
          if (!item.acceptedQty) continue;
          const poItem = po.poItems.find(p => p.inventoryItemId === item.materialId);
          const name = item.inventoryItem?.name || poItem?.itemName || 'Unknown Item';
          const entry = getOrCreate(name);
          const qty = Number(item.acceptedQty || 0);
          const lineTotal = Number(qty * (item.price || 0));
          const gstRate = Number(poItem?.gstRate || 0);
          const tax = Number((lineTotal * gstRate) / 100);

          entry.purchase += lineTotal;
          entry.taxReceivable += tax;
          entry.quantityPurchased += qty;
        }
      }
    }

    // 5. Process Purchase Returns / Debit Notes
    for (const pr of purchaseReturns) {
      for (const item of pr.items) {
        const entry = getOrCreate(item.itemName || 'Unknown Item');
        const amt = Number(item.totalAmount ?? ((item.quantity || 0) * (item.rate || 0)));
        entry.purchaseReturn += amt;
      }
    }

    // 6. Process Production Manufacturing Cost
    for (const prod of productions) {
      const prodName = prod.recipe?.product?.name || prod.recipe?.name;
      if (prodName) {
        const entry = getOrCreate(prodName);
        const prodCost = Number(prod.totalCost ?? ((prod.materialCost || 0) + (prod.laborCost || 0) + (prod.overheadCost || 0)));
        entry.mfgCost += prodCost;
      }

      // Consumed raw materials in this production batch
      for (const pi of prod.items) {
        const rawName = pi.inventoryItem?.name;
        if (rawName) {
          const rawEntry = getOrCreate(rawName);
          const usedCost = Number(pi.totalCost ?? (pi.usedQuantity * (pi.unitCost || pi.inventoryItem?.costPrice || 0)));
          rawEntry.consumptionCost += usedCost;
        }
      }
    }

    // 7. Calculate Net Profit/Loss for each item
    const report = Object.values(itemMap)
      .map(row => {
        const sale = Number(row.sale.toFixed(2));
        const saleReturn = Number(row.saleReturn.toFixed(2));
        const purchase = Number(row.purchase.toFixed(2));
        const purchaseReturn = Number(row.purchaseReturn.toFixed(2));
        const openingStock = Number(row.openingStock.toFixed(2));
        const closingStock = Number(row.closingStock.toFixed(2));
        const taxReceivable = Number(row.taxReceivable.toFixed(2));
        const taxPayable = Number(row.taxPayable.toFixed(2));
        const mfgCost = Number(row.mfgCost.toFixed(2));
        const consumptionCost = Number(row.consumptionCost.toFixed(2));

        const netRevenue = sale - saleReturn;

        // Only what was sold costs anything here. Stock bought, made or still
        // on the shelf is not a loss.
        const costOfItem = Number(row.costOfSales.toFixed(2));

        const netProfitLoss = Number((netRevenue - costOfItem).toFixed(2));

        return {
          itemName: row.itemName,
          name: row.itemName,
          sale,
          saleReturn,
          creditNote: saleReturn,
          purchase,
          purchaseReturn,
          debitNote: purchaseReturn,
          openingStock,
          closingStock,
          taxReceivable,
          taxPayable,
          mfgCost,
          consumptionCost,
          netProfitLoss,
          profit: netProfitLoss,
          revenue: sale,
          cost: costOfItem,
          quantitySold: row.quantitySold,
          margin: sale > 0 ? Number(((netProfitLoss / sale) * 100).toFixed(2)) : 0
        };
      })
      .filter(r => r.sale > 0 || r.purchase > 0 || r.saleReturn > 0 || r.purchaseReturn > 0 || r.openingStock > 0 || r.closingStock > 0 || r.mfgCost > 0 || r.consumptionCost > 0)
      .sort((a, b) => b.sale - a.sale);

    return report;
  }

  static async getItemCategoryWiseProfitLoss(franchiseId?: string, startDate?: string | Date, endDate?: string | Date) {
    const { start, end } = parseInclusiveDates(startDate, endDate);
    const dateFilter = (start || end) ? {
      createdAt: {
        ...(start ? { gte: start } : {}),
        ...(end ? { lte: end } : {})
      }
    } : {};

    const [orders, inventoryItems, products] = await Promise.all([
      prisma.order.findMany({
        where: {
          ...(franchiseId ? { franchiseId } : {}),
          status: 'COMPLETED',
          ...dateFilter
        },
        include: {
          orderItems: {
            include: {
              product: {
                include: {
                  recipe: {
                    include: {
                      recipeItems: {
                        include: { inventoryItem: true }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }),
      prisma.inventoryItem.findMany({
        where: franchiseId ? await scopeWhere(prisma, franchiseId) : {}
      }),
      prisma.product.findMany({
        where: { isActive: true },
        select: { id: true, name: true, sku: true, category: true, productType: true }
      })
    ]);

    const invItemMap = new Map(inventoryItems.map(i => [i.sku, i]));

    // Check if category is a technical material classification type rather than a business category
    const isTechnicalCategory = (cat?: string | null) => {
      if (!cat) return true;
      const clean = cat.trim().toUpperCase().replace(/[\s_-]+/g, '');
      return clean === 'FINISHEDGOOD' || clean === 'FINISHEDGOODS' || clean === 'RAWMATERIAL' || clean === 'RAWMATERIALS' || clean === 'SEMIFINISHED' || clean === 'SEMIFINISHEDGOOD';
    };

    // Build category -> item names mapping from real DB catalog
    const categoryCatalogItemsMap = new Map<string, Set<string>>();

    const addItemToCategory = (catKey?: string | null, itemName?: string | null) => {
      if (!catKey || !itemName) return;
      const normalizedKey = catKey.trim().toUpperCase();
      if (!categoryCatalogItemsMap.has(normalizedKey)) {
        categoryCatalogItemsMap.set(normalizedKey, new Set());
      }
      categoryCatalogItemsMap.get(normalizedKey)!.add(itemName.trim());
    };

    // 1. From Products: map items ONLY to their actual business category (ignoring technical category types)
    for (const p of products) {
      if (!p.name) continue;
      if (p.category && !isTechnicalCategory(p.category)) {
        addItemToCategory(p.category, p.name);
      }
    }

    const categoryMap: Record<string, {
      category: string;
      quantity: number;
      sale: number;
      revenue: number;
      cost: number;
      profit: number;
      netProfitLoss: number;
      margin: number;
    }> = {};

    for (const order of orders) {
      for (const item of order.orderItems) {
        const rawCategory = item.product?.category;
        const category = (!rawCategory || isTechnicalCategory(rawCategory)) ? 'Uncategorized' : rawCategory;
        if (!categoryMap[category]) {
          categoryMap[category] = { category, quantity: 0, sale: 0, revenue: 0, cost: 0, profit: 0, netProfitLoss: 0, margin: 0 };
        }

        const qty = item.quantity || 0;
        const lineRevenue = (item.price * qty) || ((item.totalAmount || 0) - (item.taxAmount || 0)) || (item.totalAmount || 0);

        let lineCost = 0;
        if (item.totalCost !== null && item.totalCost !== undefined) {
          lineCost = item.totalCost;
        } else if (item.product?.recipe && item.product.recipe.recipeItems?.length) {
          const scalar = qty / (item.product.recipe.yieldQty || 1);
          for (const ri of item.product.recipe.recipeItems) {
            const unitCost = ri.inventoryItem?.costPrice || ri.inventoryItem?.basePrice || 0;
            lineCost += ri.quantityRequired * scalar * unitCost;
          }
        } else {
          const invItem = invItemMap.get(item.product?.sku || '');
          const unitCost = invItem?.costPrice || 0;
          lineCost = qty * unitCost;
        }

        categoryMap[category].quantity += qty;
        categoryMap[category].sale += lineRevenue;
        categoryMap[category].revenue += lineRevenue;
        categoryMap[category].cost += lineCost;
      }
    }

    return Object.values(categoryMap).map(cat => {
      const profit = Number((cat.revenue - cat.cost).toFixed(2));
      const margin = cat.revenue > 0 ? Number(((profit / cat.revenue) * 100).toFixed(2)) : 0;
      const quantity = Number((cat.quantity || 0).toFixed(2));

      return {
        ...cat,
        quantity,
        items: quantity,
        revenue: Number(cat.revenue.toFixed(2)),
        sale: Number(cat.sale.toFixed(2)),
        cost: Number(cat.cost.toFixed(2)),
        profit,
        netProfitLoss: profit,
        margin
      };
    });
  }

  static async getStockDetailData(franchiseId?: string, startDate?: string | Date, endDate?: string | Date) {
    const start = startDate ? new Date(startDate) : undefined;
    const end = endDate ? new Date(endDate) : undefined;

    const items = await prisma.inventoryItem.findMany({
      where: {
        ...(franchiseId ? { franchiseId } : {}),
        isActive: true
      },
      orderBy: { name: 'asc' }
    });

    const itemIds = items.map(i => i.id);

    const [priorMovements, periodMovements] = await Promise.all([
      start ? prisma.stockMovement.findMany({
        where: {
          itemId: { in: itemIds },
          createdAt: { lt: start }
        }
      }) : Promise.resolve([]),
      prisma.stockMovement.findMany({
        where: {
          itemId: { in: itemIds },
          ...(start || end ? {
            createdAt: {
              ...(start ? { gte: start } : {}),
              ...(end ? { lte: end } : {})
            }
          } : {})
        }
      })
    ]);

    const priorMap: Record<string, number> = {};
    priorMovements.forEach(m => {
      const dir = getStockMovementDirection(m.movementType, m.quantity);
      if (!priorMap[m.itemId]) priorMap[m.itemId] = 0;
      if (dir === 'IN') {
        priorMap[m.itemId] += Math.abs(m.quantity);
      } else {
        priorMap[m.itemId] -= Math.abs(m.quantity);
      }
    });

    const periodInMap: Record<string, { qty: number, amt: number }> = {};
    const periodOutMap: Record<string, { qty: number, amt: number }> = {};
    periodMovements.forEach(m => {
      const dir = getStockMovementDirection(m.movementType, m.quantity);
      if (!periodInMap[m.itemId]) periodInMap[m.itemId] = { qty: 0, amt: 0 };
      if (!periodOutMap[m.itemId]) periodOutMap[m.itemId] = { qty: 0, amt: 0 };

      const absQty = Math.abs(m.quantity);
      const amt = absQty * (m.unitCost || 0);

      if (dir === 'IN') {
        periodInMap[m.itemId].qty += absQty;
        periodInMap[m.itemId].amt += amt;
      } else {
        periodOutMap[m.itemId].qty += absQty;
        periodOutMap[m.itemId].amt += amt;
      }
    });

    return items.map(item => {
      const beginningQuantity = start ? (priorMap[item.id] || 0) : 0;
      const quantityIn = periodInMap[item.id]?.qty || 0;
      const purchaseAmount = periodInMap[item.id]?.amt || 0;
      const quantityOut = periodOutMap[item.id]?.qty || 0;
      const saleAmount = periodOutMap[item.id]?.amt || 0;
      const closingQuantity = beginningQuantity + quantityIn - quantityOut;

      return {
        itemName: item.name,
        beginningQuantity: Number(beginningQuantity.toFixed(2)),
        quantityIn: Number(quantityIn.toFixed(2)),
        purchaseAmount: Number(purchaseAmount.toFixed(2)),
        quantityOut: Number(quantityOut.toFixed(2)),
        saleAmount: Number(saleAmount.toFixed(2)),
        closingQuantity: Number(closingQuantity.toFixed(2))
      };
    });
  }

  static async getItemDetailData(
    filtersOrFranchiseId?: string | { franchiseId?: string; itemName?: string; itemId?: string; productId?: string; startDate?: string | Date; endDate?: string | Date; search?: string; q?: string },
    itemNameArg?: string,
    startDateArg?: string | Date,
    endDateArg?: string | Date,
    itemIdArg?: string,
    searchArg?: string
  ): Promise<any> {
    let franchiseId: string | undefined;
    let itemName: string | undefined;
    let itemId: string | undefined;
    let startDate: string | Date | undefined;
    let endDate: string | Date | undefined;
    let search: string | undefined;

    if (typeof filtersOrFranchiseId === 'object' && filtersOrFranchiseId !== null) {
      franchiseId = filtersOrFranchiseId.franchiseId;
      itemName = filtersOrFranchiseId.itemName;
      itemId = filtersOrFranchiseId.itemId || filtersOrFranchiseId.productId;
      startDate = filtersOrFranchiseId.startDate;
      endDate = filtersOrFranchiseId.endDate;
      search = filtersOrFranchiseId.search || filtersOrFranchiseId.q;
    } else {
      franchiseId = filtersOrFranchiseId;
      itemName = itemNameArg;
      startDate = startDateArg;
      endDate = endDateArg;
      itemId = itemIdArg;
      search = searchArg;
    }

    const { start, end } = parseInclusiveDates(startDate, endDate);

    const itemWhere: any = { isActive: true };
    if (franchiseId) {
      Object.assign(itemWhere, await scopeWhere(prisma, franchiseId));
    }
    if (itemId) {
      itemWhere.id = itemId;
    } else if (itemName) {
      itemWhere.name = { contains: itemName, mode: 'insensitive' };
    }
    if (search) {
      itemWhere.AND = [
        ...(itemWhere.AND || []),
        {
          OR: [
            { name: { contains: search, mode: 'insensitive' } },
            { sku: { contains: search, mode: 'insensitive' } }
          ]
        }
      ];
    }

    const matchedItems = await prisma.inventoryItem.findMany({
      where: itemWhere,
      select: { id: true, name: true, sku: true, unit: true, currentStock: true }
    });

    const itemIds = matchedItems.map(i => i.id);

    if (itemIds.length === 0) {
      const emptyResult: any = [];
      emptyResult.summary = {
        openingQuantity: 0,
        beginningQuantity: 0,
        totalSaleQuantity: 0,
        totalPurchaseQuantity: 0,
        totalAdjustmentQuantity: 0,
        closingQuantity: 0,
        finalClosingQuantity: 0,
        totalMovements: 0,
        numberOfMovements: 0
      };
      emptyResult.data = [];
      emptyResult.items = [];
      emptyResult.movements = [];
      return emptyResult;
    }

    const purchaseTypes = ['PURCHASE_IN'];
    const saleTypes = ['SALES_OUT'];

    let priorBalance = 0;
    if (start) {
      const priorMovements = await prisma.stockMovement.findMany({
        where: {
          itemId: { in: itemIds },
          createdAt: { lt: start }
        },
        select: { movementType: true, quantity: true }
      });

      for (const m of priorMovements) {
        if (purchaseTypes.includes(m.movementType) || m.movementType === 'PRODUCTION_IN' || m.movementType === 'TRANSFER_IN' || m.movementType === 'RECALL_RETURN_IN') {
          priorBalance += Math.abs(m.quantity);
        } else if (saleTypes.includes(m.movementType) || m.movementType === 'PRODUCTION_OUT' || m.movementType === 'WASTE_OUT' || m.movementType === 'TRANSFER_OUT' || m.movementType === 'RETURN_OUT' || m.movementType === 'RETURN_QUARANTINE_IN') {
          priorBalance -= Math.abs(m.quantity);
        } else if (m.movementType === 'ADJUSTMENT') {
          priorBalance += m.quantity;
        } else {
          priorBalance += m.quantity;
        }
      }
    }

    const movements = await prisma.stockMovement.findMany({
      where: {
        itemId: { in: itemIds },
        ...(start || end ? {
          createdAt: {
            ...(start ? { gte: start } : {}),
            ...(end ? { lte: end } : {})
          }
        } : {})
      },
      include: {
        item: { select: { id: true, name: true, unit: true, sku: true } }
      },
      orderBy: { createdAt: 'asc' }
    });

    let runningBalance = priorBalance;
    let totalSaleQuantity = 0;
    let totalPurchaseQuantity = 0;
    let totalAdjustmentQuantity = 0;

    const data = movements.map(m => {
      let saleQty = 0;
      let purchaseQty = 0;
      let adjQty = 0;

      if (saleTypes.includes(m.movementType)) {
        saleQty = Math.abs(m.quantity);
        runningBalance -= saleQty;
        totalSaleQuantity += saleQty;
      } else if (purchaseTypes.includes(m.movementType)) {
        purchaseQty = Math.abs(m.quantity);
        runningBalance += purchaseQty;
        totalPurchaseQuantity += purchaseQty;
      } else if (m.movementType === 'ADJUSTMENT') {
        adjQty = m.quantity;
        runningBalance += adjQty;
        totalAdjustmentQuantity += adjQty;
      } else {
        adjQty = m.quantity;
        runningBalance += adjQty;
        totalAdjustmentQuantity += adjQty;
      }

      return {
        id: m.id,
        date: m.createdAt.toISOString(),
        transactionDate: m.createdAt.toISOString(),
        itemId: m.itemId,
        itemName: m.item?.name || '—',
        unit: m.item?.unit || 'PCS',
        movementType: m.movementType,
        saleQuantity: Number(saleQty.toFixed(2)),
        purchaseQuantity: Number(purchaseQty.toFixed(2)),
        adjustmentQuantity: Number(adjQty.toFixed(2)),
        closingQuantity: Number(runningBalance.toFixed(2)),
        referenceType: m.referenceType,
        referenceId: m.referenceId,
        note: m.note
      };
    });

    const finalClosingQuantity = runningBalance;

    const summary = {
      openingQuantity: Number(priorBalance.toFixed(2)),
      beginningQuantity: Number(priorBalance.toFixed(2)),
      totalSaleQuantity: Number(totalSaleQuantity.toFixed(2)),
      totalPurchaseQuantity: Number(totalPurchaseQuantity.toFixed(2)),
      totalAdjustmentQuantity: Number(totalAdjustmentQuantity.toFixed(2)),
      closingQuantity: Number(finalClosingQuantity.toFixed(2)),
      finalClosingQuantity: Number(finalClosingQuantity.toFixed(2)),
      totalMovements: movements.length,
      numberOfMovements: movements.length
    };

    const result: any = data;
    result.summary = summary;
    result.items = data;
    result.data = data;
    result.movements = data;

    return result;
  }

  static async getBankStatementData(franchiseIdOrFilters?: any, accountIdParam?: string, startDateParam?: string, endDateParam?: string) {
    const { franchiseId, startDate, endDate, extra } = normalizeReportFilters(franchiseIdOrFilters, startDateParam, endDateParam);
    const accountId = typeof franchiseIdOrFilters === 'object' && franchiseIdOrFilters !== null ? franchiseIdOrFilters.accountId : (accountIdParam || extra?.accountId);
    const { start, end } = parseInclusiveDates(startDate, endDate);

    // 1. Fetch relevant Bank Account(s)
    const whereAccounts: any = { type: 'BANK', status: 'ACTIVE' };
    if (franchiseId) whereAccounts.franchiseId = franchiseId;
    if (accountId && accountId !== 'ALL' && accountId !== 'NONE' && accountId !== '') {
      whereAccounts.id = accountId;
    }

    const bankAccounts = await prisma.account.findMany({
      where: whereAccounts,
      orderBy: { name: 'asc' }
    });

    if (bankAccounts.length === 0) {
      return {
        data: [],
        summary: {
          openingBalance: 0,
          totalDeposits: 0,
          totalWithdrawals: 0,
          closingBalance: 0,
          totalTransactions: 0
        },
        openingBalance: 0,
        totalDeposits: 0,
        totalWithdrawals: 0,
        closingBalance: 0,
        totalTransactions: 0,
        accountName: 'No Bank Account Found'
      };
    }

    const targetAccountIds = bankAccounts.map(a => a.id);

    // 2. Fetch all non-cancelled payments for these bank accounts
    const allPayments = await prisma.payment.findMany({
      where: {
        accountId: { in: targetAccountIds },
        isCancelled: false,
        ...this.MONEY_MOVED
      },
      include: {
        account: true,
        order: { include: { customer: true } },
        vendorInvoice: { include: { vendor: true } }
      },
      orderBy: { createdAt: 'asc' }
    });

    const getPaymentDirection = (p: any) => this.paymentDirection(p);

    // Calculate initial base balance for each account before all historical payments
    const accountNetChange = new Map<string, number>();
    targetAccountIds.forEach(id => accountNetChange.set(id, 0));

    allPayments.forEach(p => {
      const accId = p.accountId || '';
      const dir = getPaymentDirection(p);
      const amt = Number(p.paidAmount || 0);
      const curr = accountNetChange.get(accId) || 0;
      accountNetChange.set(accId, curr + (dir === 'IN' ? amt : -amt));
    });

    const accountInitialBalance = new Map<string, number>();
    bankAccounts.forEach(acc => {
      const net = accountNetChange.get(acc.id) || 0;
      accountInitialBalance.set(acc.id, (acc.balance || 0) - net);
    });

    // Calculate opening balance per account at startDate
    const accountOpeningBalanceAtStart = new Map<string, number>();
    const accountRunningBalance = new Map<string, number>();

    bankAccounts.forEach(acc => {
      const initial = accountInitialBalance.get(acc.id) || 0;
      accountOpeningBalanceAtStart.set(acc.id, initial);
    });

    const priorPayments = start ? allPayments.filter(p => p.createdAt < start) : [];
    priorPayments.forEach(p => {
      const accId = p.accountId || '';
      const dir = getPaymentDirection(p);
      const amt = Number(p.paidAmount || 0);
      const curr = accountOpeningBalanceAtStart.get(accId) || 0;
      accountOpeningBalanceAtStart.set(accId, curr + (dir === 'IN' ? amt : -amt));
    });

    bankAccounts.forEach(acc => {
      accountRunningBalance.set(acc.id, accountOpeningBalanceAtStart.get(acc.id) || 0);
    });

    let totalOpeningBalance = 0;
    bankAccounts.forEach(acc => {
      totalOpeningBalance += accountOpeningBalanceAtStart.get(acc.id) || 0;
    });

    // Filter payments within the active period
    const periodPayments = allPayments.filter(p => {
      if (start && p.createdAt < start) return false;
      if (end && p.createdAt > end) return false;
      return true;
    });

    let totalDeposits = 0;
    let totalWithdrawals = 0;

    const data = periodPayments.map(p => {
      const accId = p.accountId || '';
      const dir = getPaymentDirection(p);
      const amt = Number(p.paidAmount || 0);
      const deposit = dir === 'IN' ? amt : 0;
      const withdrawal = dir === 'OUT' ? amt : 0;

      totalDeposits += deposit;
      totalWithdrawals += withdrawal;

      // Update account-specific running balance
      const currentAccBal = (accountRunningBalance.get(accId) || 0) + (deposit - withdrawal);
      accountRunningBalance.set(accId, currentAccBal);

      let description = '';
      if (p.entityType === 'CUSTOMER') {
        const custName = p.order?.customer?.name || p.order?.customerName || (p.entityId ? 'Customer' : 'Walk-in Customer');
        description = p.order?.invoiceNum ? `Customer Receipt - ${custName} (${p.order.invoiceNum})` : `Customer Receipt - ${custName}`;
      } else if (p.entityType === 'VENDOR') {
        const vendName = p.vendorInvoice?.vendor?.name || 'Vendor';
        description = p.vendorInvoice?.invoiceNumber ? `Vendor Payment - ${vendName} (${p.vendorInvoice.invoiceNumber})` : `Vendor Payment - ${vendName}`;
      } else if (p.sourceModule === 'EXPENSE') {
        description = p.transactionRef || 'Expense Payment';
      } else {
        description = p.transactionRef || p.paymentNumber || 'Bank Transaction';
      }

      const reference = p.paymentNumber || p.transactionRef || (p.linkedDocId ? `DOC-${p.linkedDocId.slice(0, 8)}` : '—');

      return {
        id: p.id,
        date: p.createdAt.toISOString(),
        transactionDate: p.createdAt.toISOString(),
        accountName: p.account?.name || 'Bank',
        accountId: p.accountId,
        description,
        particulars: description,
        reference,
        refNo: reference,
        referenceNo: reference,
        paymentNumber: p.paymentNumber,
        paymentMode: p.paymentMode,
        method: p.paymentMode,
        type: dir === 'IN' ? 'DEPOSIT' : 'WITHDRAWAL',
        flow: dir,
        debit: withdrawal,
        credit: deposit,
        withdrawal: withdrawal,
        deposit: deposit,
        withdrawalAmount: withdrawal,
        depositAmount: deposit,
        debitAmount: withdrawal,
        creditAmount: deposit,
        balance: Number(currentAccBal.toFixed(2)),
        balanceAmount: Number(currentAccBal.toFixed(2)),
        runningBalance: Number(currentAccBal.toFixed(2)),
        accountBalance: Number(currentAccBal.toFixed(2))
      };
    });

    let totalClosingBalance = 0;
    bankAccounts.forEach(acc => {
      totalClosingBalance += accountRunningBalance.get(acc.id) || 0;
    });

    totalOpeningBalance = Number(totalOpeningBalance.toFixed(2));
    totalDeposits = Number(totalDeposits.toFixed(2));
    totalWithdrawals = Number(totalWithdrawals.toFixed(2));
    totalClosingBalance = Number(totalClosingBalance.toFixed(2));

    const summary = {
      openingBalance: totalOpeningBalance,
      totalDeposits,
      totalWithdrawals,
      closingBalance: totalClosingBalance,
      totalTransactions: data.length
    };

    return {
      data,
      summary,
      openingBalance: totalOpeningBalance,
      totalDeposits,
      totalWithdrawals,
      closingBalance: totalClosingBalance,
      totalTransactions: data.length,
      accountName: bankAccounts.length === 1 ? bankAccounts[0].name : 'All Bank Accounts'
    };
  }

  static async getDiscountReportData(franchiseIdOrFilters?: any, startDateParam?: string, endDateParam?: string) {
    const { franchiseId, startDate, endDate } = normalizeReportFilters(franchiseIdOrFilters, startDateParam, endDateParam);
    const { start, end } = parseInclusiveDates(startDate, endDate);
    const dateFilter = (start || end) ? {
      createdAt: {
        ...(start ? { gte: start } : {}),
        ...(end ? { lte: end } : {})
      }
    } : {};

    const sales = await prisma.order.findMany({
      where: {
        ...(franchiseId ? { franchiseId } : {}),
        discountAmount: { gt: 0 },
        status: 'COMPLETED',
        ...dateFilter
      },
      include: { customer: true },
      orderBy: { createdAt: 'desc' }
    });

    const data = sales.map((s: any) => ({
      date: s.createdAt.toISOString(),
      invoiceNo: s.invoiceNum,
      partyName: s.customer?.name || "Cash Customer",
      totalAmount: s.totalAmount + s.discountAmount, // original before discount
      discountAmount: s.discountAmount,
      finalAmount: s.totalAmount
    }));

    const totalDiscount = data.reduce((acc: number, r: any) => acc + r.discountAmount, 0);
    return { data, totalDiscount };
  }

  static async getGSTR1Data(franchiseIdOrFilters?: any, startDateParam?: string | Date, endDateParam?: string | Date) {
    const { franchiseId, startDate, endDate, extra } = normalizeReportFilters(franchiseIdOrFilters, startDateParam, endDateParam);
    const books = await gstBooks(franchiseId);
    const dateFilter = buildCreatedAtFilter(startDate, endDate);
    const partyId = extra?.partyId;
    const gstRate = extra?.gstRate !== undefined && extra?.gstRate !== '' ? Number(extra.gstRate) : undefined;

    const orders = await prisma.order.findMany({
      where: finalSaleWhere({
        ...saleBooks(books),
        ...(partyId ? { AND: [{ OR: [{ customerId: partyId }, { partyId }] }] } : {}),
        ...dateFilter
      }),
      include: { customer: true, franchise: { select: { location: true } }, orderItems: { include: { product: true } } },
      orderBy: { createdAt: 'desc' }
    });

    const sellerStates = await resolveSellerStatesFor(orders.map((o) => o.franchiseId));

    const partyOf = await gstPartiesFor(orders);

    const toRow = (o: any) => {
      const party = partyOf(o);
      const split = splitGstAmount(o.taxAmount || 0, o.stateOfSupply, sellerStates.get(o.franchiseId) ?? null);
      const isB2B = Boolean(party.gstin);
      const taxableValue = o.subTotal || 0;
      const taxAmount = o.taxAmount || 0;
      const taxRate = taxableValue > 0 ? Number(((taxAmount / taxableValue) * 100).toFixed(2)) : 0;

      return {
        invoiceNo: o.invoiceNum || o.id,
        date: o.createdAt.toISOString().split('T')[0],
        partyName: party.name,
        gstin: party.gstin || '—',
        customerGstin: party.gstin || '—',
        b2bType: isB2B ? 'B2B' : 'B2C',
        placeOfSupply: o.stateOfSupply || '—',
        value: o.totalAmount || 0,
        taxRate,
        cessRate: 0,
        taxableValue: Number(taxableValue.toFixed(2)),
        igst: Number(split.igst.toFixed(2)),
        cgst: Number(split.cgst.toFixed(2)),
        sgst: Number(split.sgst.toFixed(2)),
        integratedTax: Number(split.igst.toFixed(2)),
        centralTax: Number(split.cgst.toFixed(2)),
        stateTax: Number(split.sgst.toFixed(2)),
        cessAmount: 0,
        totalTax: Number(taxAmount.toFixed(2)),
        totalAmount: Number((o.totalAmount || 0).toFixed(2))
      };
    };

    // A TAX_INVOICE order is final at any non-REFUNDED status (see
    // finalSaleWhere) — only a REFUNDED POS order is a "return" row here.
    let sale = orders.filter((o: any) => o.status !== 'REFUNDED').map(toRow);
    let saleReturn = orders.filter((o: any) => o.status === 'REFUNDED').map(toRow);
    if (gstRate !== undefined && !Number.isNaN(gstRate)) {
      sale = sale.filter((r) => r.taxRate === gstRate);
      saleReturn = saleReturn.filter((r) => r.taxRate === gstRate);
    }

    // Applicable Sales Credit Notes (approved returns with a backfilled tax
    // split) adjust GSTR-1 as negative rows rather than mutating the
    // original Tax Invoice.
    const { issued } = await creditNotesOf(books, dateFilter);
    const creditNotes = issued.filter((r) => !partyId || r.customerId === partyId).map((r) => ({
      invoiceNo: r.number,
      date: r.date.toISOString().split('T')[0],
      partyName: r.partyName,
      gstin: r.gstin,
      taxableValue: -r.taxableValue,
      cgst: -r.cgst,
      sgst: -r.sgst,
      igst: -r.igst,
      totalTax: -r.taxAmount
    }));

    const totalTaxableValue = sale.reduce((s, r) => s + r.taxableValue, 0) + creditNotes.reduce((s, r) => s + r.taxableValue, 0);
    const totalOutputGST = sale.reduce((s, r) => s + r.totalTax, 0) + creditNotes.reduce((s, r) => s + r.totalTax, 0);

    return {
      sale,
      saleReturn,
      creditNotes,
      totalTaxableValue,
      totalOutputGST
    };
  }

  static async getGSTR2Data(franchiseIdOrFilters?: any, startDateParam?: string, endDateParam?: string) {
    const { franchiseId, startDate, endDate, extra } = normalizeReportFilters(franchiseIdOrFilters, startDateParam, endDateParam);
    // The Purchase Bill's own billDate is the GST-reporting date — not
    // createdAt (when the row was inserted, which can lag the bill's real
    // date). PurchaseReturn has no equivalent separate date field, so debit
    // notes below still filter on createdAt.
    const billDateFilter = buildBillDateFilter(startDate, endDate);
    const books = await gstBooks(franchiseId);
    const dateFilter = buildCreatedAtFilter(startDate, endDate);
    const partyId = extra?.partyId;
    const gstRate = extra?.gstRate !== undefined && extra?.gstRate !== '' ? Number(extra.gstRate) : undefined;

    // Queries VendorInvoice (the Purchase Bill) directly — a PO or GRN with
    // no bill against it never appears here, satisfying "PO/GRN alone must
    // not create GST entries."
    const invoices = await prisma.vendorInvoice.findMany({
      where: {
        procurementOrder: { ...books.orders, status: { not: 'CANCELLED' as any } },
        ...(partyId ? { vendorId: partyId } : {}),
        ...billDateFilter
      },
      include: { vendor: true, procurementOrder: { select: { poNumber: true } } },
      orderBy: { createdAt: 'desc' }
    });

    let data = invoices.map(inv => {
      const taxableValue = inv.subtotal || 0;
      const totalTax = (inv.igst || 0) + (inv.cgst || 0) + (inv.sgst || 0);
      return {
        invoiceNumber: inv.invoiceNumber,
        poNumber: inv.procurementOrder?.poNumber || inv.poId,
        date: (inv.billDate || inv.createdAt).toISOString().split('T')[0],
        vendorName: inv.vendor?.name || '—',
        vendorGstin: inv.vendor?.gstNumber || '—',
        // Bills made from a GRN, and older ones, have no place of supply: the
        // vendor's own state stands in for it.
        placeOfSupply: inv.stateOfSupply || inv.vendor?.state || '—',
        taxableValue,
        taxRate: taxableValue > 0 ? Number(((totalTax / taxableValue) * 100).toFixed(2)) : 0,
        igst: inv.igst || 0,
        cgst: inv.cgst || 0,
        sgst: inv.sgst || 0,
        // No cess field exists on VendorInvoice — 0 honestly reports "not
        // tracked," not a fabricated non-zero figure.
        cessAmount: 0,
        // No reverse-charge flag/config exists anywhere in this schema.
        // Defaulting to 'N' is the correct GST default (RCM is the
        // exception, not the rule, absent an explicit marking) — this must
        // never default to 'Y', which would be fabricating a compliance
        // classification with real legal weight.
        reverseCharge: 'N',
        totalTax,
        eligibleItc: totalTax,
        totalAmount: inv.amount,
        status: inv.status
      };
    });
    // A branch's purchases from HQ are HQ's invoices to it.
    if (!partyId || partyId === books.hqId) {
      data.push(...(await inwardFromHq(books, finalSaleWhere(dateFilter))).map(r => ({
        invoiceNumber: r.invoiceNumber, poNumber: '—', date: r.date.toISOString().split('T')[0],
        vendorName: r.vendorName, vendorGstin: r.vendorGstin, placeOfSupply: r.placeOfSupply, taxableValue: r.taxableValue,
        taxRate: r.taxableValue > 0 ? Number(((r.totalTax / r.taxableValue) * 100).toFixed(2)) : 0,
        igst: r.igst, cgst: r.cgst, sgst: r.sgst, cessAmount: 0, reverseCharge: 'N',
        totalTax: r.totalTax, eligibleItc: r.totalTax, totalAmount: r.totalAmount, status: r.status as any
      })));
    }
    if (gstRate !== undefined && !Number.isNaN(gstRate)) {
      data = data.filter((r) => r.taxRate === gstRate);
    }

    // Applicable Purchase Debit Notes adjust GSTR-2 as negative rows rather
    // than mutating the original Purchase Bill.
    const debitNoteRows = await prisma.purchaseReturn.findMany({
      where: {
        ...debitNotesWhere(books, dateFilter),
        ...(partyId ? { vendorId: partyId } : {})
      },
      include: { vendor: true }
    });
    const debitNotes = debitNoteRows.map((r) => ({
      returnNumber: r.returnNumber,
      date: r.createdAt.toISOString().split('T')[0],
      vendorName: r.vendor?.name || '—',
      vendorGstin: r.vendor?.gstNumber || '—',
      taxableValue: -(r.taxableValue || 0),
      cgst: -(r.cgst || 0),
      sgst: -(r.sgst || 0),
      igst: -(r.igst || 0),
      totalTax: -(r.taxAmount || 0)
    }));

    if (!partyId || partyId === books.hqId) {
      debitNotes.push(...(await creditNotesOf(books, dateFilter)).received.map(r => ({
        returnNumber: r.number, date: r.date.toISOString().split('T')[0], vendorName: r.partyName, vendorGstin: r.gstin,
        taxableValue: -r.taxableValue, cgst: -r.cgst, sgst: -r.sgst, igst: -r.igst, totalTax: -r.taxAmount
      })));
    }

    const totalTaxableValue = data.reduce((s, r) => s + r.taxableValue, 0) + debitNotes.reduce((s, r) => s + r.taxableValue, 0);
    const totalInputGST = data.reduce((s, r) => s + r.totalTax, 0) + debitNotes.reduce((s, r) => s + r.totalTax, 0);

    return {
      data,
      debitNotes,
      totalTaxableValue,
      totalInputGST
    };
  }

  static async getGSTR3BData(franchiseIdOrFilters?: any, startDateParam?: string | Date, endDateParam?: string | Date) {
    const { franchiseId, startDate, endDate } = normalizeReportFilters(franchiseIdOrFilters, startDateParam, endDateParam);
    const books = await gstBooks(franchiseId);
    const dateFilter = buildCreatedAtFilter(startDate, endDate);
    const billDateFilter = buildBillDateFilter(startDate, endDate);

    const [orders, purchasesAgg, creditNotes, debitNotes, inward] = await Promise.all([
      prisma.order.findMany({
        where: finalSaleWhere({ ...saleBooks(books), ...dateFilter }),
        select: { subTotal: true, taxAmount: true, totalAmount: true, stateOfSupply: true, franchiseId: true, partyType: true, partyId: true, customer: { select: { name: true, gstNumber: true } } }
      }),
      prisma.vendorInvoice.aggregate({
        where: {
          procurementOrder: { ...books.orders, status: { not: 'CANCELLED' as any } },
          ...billDateFilter
        },
        _sum: { subtotal: true, cgst: true, sgst: true, igst: true }
      }),
      creditNotesOf(books, dateFilter),
      prisma.purchaseReturn.findMany({ where: debitNotesWhere(books, dateFilter), select: { taxableValue: true, cgst: true, sgst: true, igst: true, taxAmount: true } }),
      inwardFromHq(books, finalSaleWhere(dateFilter))
    ]);
    const creditNoteAgg = { _sum: sumNotes(creditNotes.issued) };
    // Input tax: vendors' bills and HQ's bills to the branch, less goods returned to either.
    const debitNoteAgg = { _sum: sumNotes([...debitNotes, ...creditNotes.received]) };
    const fromHq = sumNotes(inward);
    purchasesAgg._sum = { subtotal: (purchasesAgg._sum.subtotal || 0) + fromHq.taxableValue, cgst: (purchasesAgg._sum.cgst || 0) + fromHq.cgst, sgst: (purchasesAgg._sum.sgst || 0) + fromHq.sgst, igst: (purchasesAgg._sum.igst || 0) + fromHq.igst };
    const partyOf = await gstPartiesFor(orders);

    const sellerStates = await resolveSellerStatesFor(orders.map((o) => o.franchiseId));

    let outputTaxable = 0;
    let outputTax = 0;
    let outputIgst = 0;
    let outputCgst = 0;
    let outputSgst = 0;
    const unregisteredInterState = { taxableValue: 0, tax: 0 };

    orders.forEach(o => {
      outputTaxable += o.subTotal || 0;
      const t = o.taxAmount || 0;
      outputTax += t;
      const split = splitGstAmount(t, o.stateOfSupply, sellerStates.get(o.franchiseId) ?? null);
      outputIgst += split.igst;
      if (split.igst > 0 && !partyOf(o).gstin) {
        unregisteredInterState.taxableValue += o.subTotal || 0;
        unregisteredInterState.tax += split.igst;
      }
      outputCgst += split.cgst;
      outputSgst += split.sgst;
    });

    // Net approved Sales Credit Notes against output tax/taxable value.
    outputTaxable -= creditNoteAgg._sum.taxableValue || 0;
    outputTax -= creditNoteAgg._sum.taxAmount || 0;
    outputIgst -= creditNoteAgg._sum.igst || 0;
    outputCgst -= creditNoteAgg._sum.cgst || 0;
    outputSgst -= creditNoteAgg._sum.sgst || 0;

    // Net approved Purchase Debit Notes against input tax (ITC reversal).
    // "Eligible ITC" has only one modeled bucket here — every Purchase
    // Bill's persisted CGST/SGST/IGST, under "All other ITC" — because
    // nothing in the schema classifies ITC into import-of-goods/services,
    // reverse-charge, ISD, or ineligible/blocked credit. Do not split this
    // into those categories without a real field to back them.
    const inputCgst = (purchasesAgg._sum.cgst || 0) - (debitNoteAgg._sum.cgst || 0);
    const inputSgst = (purchasesAgg._sum.sgst || 0) - (debitNoteAgg._sum.sgst || 0);
    const inputIgst = (purchasesAgg._sum.igst || 0) - (debitNoteAgg._sum.igst || 0);
    const totalInputTax = inputCgst + inputSgst + inputIgst;

    // Net GST Payable per statutory component-wise ITC utilization (IGST
    // ITC -> IGST -> CGST -> SGST liability; CGST ITC -> CGST -> IGST only;
    // SGST ITC -> SGST -> IGST only) — never a flat total-minus-total, which
    // would implicitly allow invalid CGST<->SGST cross-utilization.
    const utilization = computeGstUtilization(
      { cgst: outputCgst, sgst: outputSgst, igst: outputIgst },
      { cgst: inputCgst, sgst: inputSgst, igst: inputIgst }
    );

    return {
      outwardSupplies: [
        {
          description: 'Outward taxable supplies (other than zero rated, nil rated and exempted)',
          taxableValue: Number(outputTaxable.toFixed(2)),
          igst: Number(outputIgst.toFixed(2)),
          cgst: Number(outputCgst.toFixed(2)),
          sgst: Number(outputSgst.toFixed(2)),
          cess: 0
        }
      ],
      interStateSupplies: unregisteredInterState.tax > 0 ? [
        {
          description: 'Supplies made to Unregistered Persons',
          taxableValue: Number(unregisteredInterState.taxableValue.toFixed(2)),
          integratedTax: Number(unregisteredInterState.tax.toFixed(2))
        }
      ] : [],
      eligibleITC: {
        available: [
          { description: 'All other ITC', igst: Number(inputIgst.toFixed(2)), cgst: Number(inputCgst.toFixed(2)), sgst: Number(inputSgst.toFixed(2)), cess: 0 }
        ],
        ineligible: []
      },
      exemptSupplies: [],
      netGstLiability: {
        cgst: utilization.netCgst,
        sgst: utilization.netSgst,
        igst: utilization.netIgst
      },
      summary: {
        totalOutputTax: Number(outputTax.toFixed(2)),
        totalInputTax: Number(totalInputTax.toFixed(2)),
        netGstPayable: utilization.netTotal
      }
    };
  }

  static async getGSTR9Data(franchiseIdOrFilters?: any, financialYearParam?: string) {
    const franchiseId = typeof franchiseIdOrFilters === 'string' ? franchiseIdOrFilters : (franchiseIdOrFilters?.franchiseId);
    const financialYear = typeof franchiseIdOrFilters === 'object' && franchiseIdOrFilters?.financialYear ? franchiseIdOrFilters.financialYear : financialYearParam;
    // The frontend always sends an explicit FY now; this fallback only
    // covers a caller that genuinely omits it, derived from today's date
    // (April-start FY) rather than a stale hardcoded year.
    const fy = financialYear || (() => {
      const now = new Date();
      const y = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
      return `${y}-${y + 1}`;
    })();
    const [startYearStr] = fy.split('-');
    const startYear = parseInt(startYearStr, 10);
    const fyStart = new Date(startYear, 3, 1);
    const fyEnd = new Date(startYear + 1, 2, 31, 23, 59, 59);

    const books = await gstBooks(franchiseId);
    const yearFilter = { createdAt: { gte: fyStart, lte: fyEnd } };
    const [orders, purchasesAgg, creditNotes, debitNotes, inward] = await Promise.all([
      prisma.order.findMany({
        where: finalSaleWhere({ ...saleBooks(books), ...yearFilter }),
        select: { subTotal: true, taxAmount: true, stateOfSupply: true, franchiseId: true, partyType: true, partyId: true, customer: { select: { name: true, gstNumber: true } } }
      }),
      prisma.vendorInvoice.aggregate({
        where: {
          procurementOrder: { ...books.orders, status: { not: 'CANCELLED' as any } },
          ...buildBillDateFilter(fyStart, fyEnd)
        },
        _sum: { subtotal: true, cgst: true, sgst: true, igst: true }
      }),
      creditNotesOf(books, yearFilter),
      prisma.purchaseReturn.findMany({ where: debitNotesWhere(books, yearFilter), select: { taxableValue: true, cgst: true, sgst: true, igst: true, taxAmount: true } }),
      inwardFromHq(books, finalSaleWhere(yearFilter))
    ]);
    const creditNoteAgg = { _sum: sumNotes(creditNotes.issued) };
    // Input tax: vendors' bills and HQ's bills to the branch, less goods returned to either.
    const debitNoteAgg = { _sum: sumNotes([...debitNotes, ...creditNotes.received]) };
    const fromHq = sumNotes(inward);
    purchasesAgg._sum = { subtotal: (purchasesAgg._sum.subtotal || 0) + fromHq.taxableValue, cgst: (purchasesAgg._sum.cgst || 0) + fromHq.cgst, sgst: (purchasesAgg._sum.sgst || 0) + fromHq.sgst, igst: (purchasesAgg._sum.igst || 0) + fromHq.igst };
    const partyOf = await gstPartiesFor(orders);

    const sellerStates = await resolveSellerStatesFor(orders.map((o) => o.franchiseId));

    // B2B (customer has a real GSTIN on file) vs B2C (unregistered) — same
    // classification GSTR-1 already uses, not re-derived differently here.
    const b2b = { taxableValue: 0, cgst: 0, sgst: 0, igst: 0 };
    const b2c = { taxableValue: 0, cgst: 0, sgst: 0, igst: 0 };
    orders.forEach((o) => {
      const isB2B = Boolean(partyOf(o).gstin);
      const bucket = isB2B ? b2b : b2c;
      bucket.taxableValue += o.subTotal || 0;
      const split = splitGstAmount(o.taxAmount || 0, o.stateOfSupply, sellerStates.get(o.franchiseId) ?? null);
      bucket.cgst += split.cgst;
      bucket.sgst += split.sgst;
      bucket.igst += split.igst;
    });

    const creditDebitAdj = {
      taxableValue: -(creditNoteAgg._sum.taxableValue || 0),
      cgst: -(creditNoteAgg._sum.cgst || 0),
      sgst: -(creditNoteAgg._sum.sgst || 0),
      igst: -(creditNoteAgg._sum.igst || 0),
    };

    const totalOutward = {
      taxableValue: b2b.taxableValue + b2c.taxableValue + creditDebitAdj.taxableValue,
      cgst: b2b.cgst + b2c.cgst + creditDebitAdj.cgst,
      sgst: b2b.sgst + b2c.sgst + creditDebitAdj.sgst,
      igst: b2b.igst + b2c.igst + creditDebitAdj.igst,
    };
    const outputTax = totalOutward.cgst + totalOutward.sgst + totalOutward.igst;

    // Eligible ITC — one modeled bucket (no eligibility/RCM classification
    // exists anywhere in the schema, so nothing here is split into
    // "reverse charge" vs "normal" ITC; the previous version of this report
    // mislabeled every ordinary Purchase Bill as reverse-charge inward
    // supply, which was simply wrong, not a real RCM classification).
    const itc = {
      taxableValue: (purchasesAgg._sum.subtotal || 0) - (debitNoteAgg._sum.taxableValue || 0),
      cgst: (purchasesAgg._sum.cgst || 0) - (debitNoteAgg._sum.cgst || 0),
      sgst: (purchasesAgg._sum.sgst || 0) - (debitNoteAgg._sum.sgst || 0),
      igst: (purchasesAgg._sum.igst || 0) - (debitNoteAgg._sum.igst || 0),
    };
    const inputTax = itc.cgst + itc.sgst + itc.igst;

    const utilization = computeGstUtilization(
      { cgst: totalOutward.cgst, sgst: totalOutward.sgst, igst: totalOutward.igst },
      { cgst: itc.cgst, sgst: itc.sgst, igst: itc.igst }
    );

    const round = (n: number) => Number((n || 0).toFixed(2));
    const round4 = (r: { taxableValue: number; cgst: number; sgst: number; igst: number }) => ({
      taxableValue: round(r.taxableValue), cgst: round(r.cgst), sgst: round(r.sgst), igst: round(r.igst), cess: 0
    });

    return {
      financialYear: fy,
      outwardSupplies: [
        { category: 'B2B Sales', ...round4(b2b) },
        { category: 'B2C Sales', ...round4(b2c) },
        { category: 'Credit/Debit Note Adjustments', ...round4(creditDebitAdj) },
        { category: 'Total Outward Supplies', ...round4(totalOutward) }
      ],
      itcSummary: {
        ...round4(itc),
        total: round(inputTax)
      },
      reconciliation: {
        totalOutputGst: round(outputTax),
        eligibleItc: round(inputTax),
        netGstPayable: utilization.netTotal
      },
      summary: {
        totalOutputTax: round(outputTax),
        totalInputTax: round(inputTax),
        netTaxPayable: utilization.netTotal
      }
    };
  }

  static async getHsnSummaryData(franchiseIdOrFilters?: any, startDateParam?: string | Date, endDateParam?: string | Date) {
    const { franchiseId, startDate, endDate, extra } = normalizeReportFilters(franchiseIdOrFilters, startDateParam, endDateParam);
    const { start, end } = parseInclusiveDates(startDate, endDate);
    const dateFilter = (start || end) ? {
      createdAt: {
        ...(start ? { gte: start } : {}),
        ...(end ? { lte: end } : {})
      }
    } : {};
    const books = await gstBooks(franchiseId);
    const partyId = extra?.partyId;
    const gstRate = extra?.gstRate !== undefined && extra?.gstRate !== '' ? Number(extra.gstRate) : undefined;

    const orders = await prisma.order.findMany({
      where: finalSaleWhere({
        ...saleBooks(books),
        ...(partyId ? { AND: [{ OR: [{ customerId: partyId }, { partyId }] }] } : {}),
        // Goods only — service lines belong to the SAC report, never HSN.
        orderItems: { some: { product: { productType: { not: 'SERVICE' } } } },
        ...dateFilter
      }),
      include: {
        orderItems: { include: { product: true } }
      }
    });

    const sellerStates = await resolveSellerStatesFor(orders.map((o) => o.franchiseId));

    const invItems = await prisma.inventoryItem.findMany({ select: { id: true, sku: true, name: true, hsnCode: true } });
    const invBySku = new Map<string, string>();
    const invByName = new Map<string, string>();
    for (const inv of invItems) {
      if (inv.sku && inv.hsnCode) invBySku.set(inv.sku, inv.hsnCode);
      if (inv.name && inv.hsnCode) invByName.set(inv.name.toLowerCase().trim(), inv.hsnCode);
    }

    const hsnMap: Record<string, {
      hsn: string; productName: string; unit: string; gstRate: number; quantity: number;
      totalValue: number; taxableValue: number;
      igstAmount: number; cgstAmount: number; sgstAmount: number;
    }> = {};

    orders.forEach(o => {
      const orderSubTotal = o.subTotal || 0;
      const orderTax = o.taxAmount || 0;
      const franchiseLocation = sellerStates.get(o.franchiseId) ?? null;

      const goodsItems = o.orderItems.filter((item) => item.product?.productType !== 'SERVICE');
      const orderTotalGross = goodsItems.reduce((sum, it) => sum + (it.quantity || 0) * (it.price || 0), 0);

      goodsItems.forEach(item => {
        let hsn: string | null | undefined = item.product?.hsnCode;
        if (!hsn && item.product?.sku && invBySku.has(item.product.sku)) {
          hsn = invBySku.get(item.product.sku);
        }
        if (!hsn && item.product?.name && invByName.has(item.product.name.toLowerCase().trim())) {
          hsn = invByName.get(item.product.name.toLowerCase().trim());
        }
        hsn = hsn || 'NA';

        const key = `${hsn}|${item.product?.id || 'unknown'}|${item.unit || 'UNIT'}`;
        if (!hsnMap[key]) {
          hsnMap[key] = {
            hsn,
            productName: item.product?.name || 'Unknown Product',
            unit: item.unit || 'UNIT',
            gstRate: item.product?.taxPercent || 0,
            quantity: 0,
            totalValue: 0,
            taxableValue: 0,
            igstAmount: 0,
            cgstAmount: 0,
            sgstAmount: 0
          };
        }

        const lineGross = (item.quantity || 0) * (item.price || 0);
        let lineTaxable = lineGross;

        // item.totalAmount is NOT a reliable "tax-inclusive line total" —
        // its meaning differs by which flow created the OrderItem row: the
        // Tax Invoice / quotation-conversion flows persist taxable+tax
        // (inclusive), but POS's addItemsToOrder persists price*quantity
        // (tax-exclusive, identical to lineGross). Subtracting taxAmount
        // from it there double-deducts GST and understated every
        // POS-sourced HSN row by exactly its tax amount (₹105 taxable
        // showing as ₹99.75). quantity*price is the one value every
        // creation path agrees is tax-exclusive, so it — net of whichever
        // discount actually applies — is the only safe taxable-value basis.
        if (item.discountPct && item.discountPct > 0) {
          const lineDiscount = Number(((lineGross * item.discountPct) / 100).toFixed(2));
          lineTaxable = Math.max(0, lineGross - lineDiscount);
        } else if (o.discountAmount && o.discountAmount > 0 && orderTotalGross > 0) {
          const discountRatio = lineGross / orderTotalGross;
          const lineDiscount = Number(((o.discountAmount || 0) * discountRatio).toFixed(2));
          lineTaxable = Math.max(0, lineGross - lineDiscount);
        }

        // The persisted per-line taxAmount is trustworthy in every creation
        // path (it's always the real GST computed on that line at save
        // time) — trust it directly instead of re-deriving GST from a
        // taxable value that may be discount-adjusted differently.
        let lineTax: number;
        if (typeof item.taxAmount === 'number' && item.taxAmount > 0) {
          lineTax = item.taxAmount;
        } else if (orderSubTotal > 0 && orderTax > 0) {
          lineTax = Number(((lineTaxable / orderSubTotal) * orderTax).toFixed(2));
        } else {
          lineTax = Number(((lineTaxable * (item.product?.taxPercent || 0)) / 100).toFixed(2));
        }

        const lineTotal = Number((lineTaxable + lineTax).toFixed(2));
        const split = splitGstAmount(lineTax, o.stateOfSupply, franchiseLocation);

        hsnMap[key].quantity += item.quantity || 0;
        hsnMap[key].taxableValue += lineTaxable;
        hsnMap[key].igstAmount += split.igst;
        hsnMap[key].cgstAmount += split.cgst;
        hsnMap[key].sgstAmount += split.sgst;
        hsnMap[key].totalValue += lineTotal;
      });
    });

    let rows = Object.values(hsnMap);
    if (gstRate !== undefined && !Number.isNaN(gstRate)) {
      rows = rows.filter((r) => r.gstRate === gstRate);
    }

    return rows.map(h => ({
      hsn: h.hsn,
      productName: h.productName,
      unit: h.unit,
      quantity: Number(h.quantity.toFixed(3)),
      gstRate: h.gstRate,
      totalValue: Number(h.totalValue.toFixed(2)),
      taxableValue: Number(h.taxableValue.toFixed(2)),
      igstAmount: Number(h.igstAmount.toFixed(2)),
      cgstAmount: Number(h.cgstAmount.toFixed(2)),
      sgstAmount: Number(h.sgstAmount.toFixed(2)),
      addCess: null
    }));
  }

  static async getSaleSummaryByHSNData(franchiseIdOrFilters?: any, startDateParam?: string | Date, endDateParam?: string | Date) {
    return this.getHsnSummaryData(franchiseIdOrFilters, startDateParam, endDateParam);
  }

  // Services sold through the normal sales flow (Product.productType ===
  // 'SERVICE', with a sacCode), grouped by SAC — replaces the old
  // Expense-category-as-fake-SAC version, which never matched a real
  // service sale and never computed any GST. Correctly returns [] until
  // real service products exist and are sold.
  static async getSacReportData(franchiseIdOrFilters?: any, startDateParam?: string | Date, endDateParam?: string | Date) {
    const { franchiseId, startDate, endDate, extra } = normalizeReportFilters(franchiseIdOrFilters, startDateParam, endDateParam);
    const dateFilter = buildCreatedAtFilter(startDate, endDate);
    const books = await gstBooks(franchiseId);
    const partyId = extra?.partyId;
    const gstRate = extra?.gstRate !== undefined && extra?.gstRate !== '' ? Number(extra.gstRate) : undefined;

    const orders = await prisma.order.findMany({
      where: finalSaleWhere({
        ...saleBooks(books),
        ...(partyId ? { AND: [{ OR: [{ customerId: partyId }, { partyId }] }] } : {}),
        orderItems: { some: { product: { productType: 'SERVICE' } } },
        ...dateFilter
      }),
      include: { orderItems: { include: { product: true } } },
      orderBy: { createdAt: 'desc' }
    });

    const sellerStates = await resolveSellerStatesFor(orders.map((o) => o.franchiseId));

    const sacMap: Record<string, {
      sacCode: string; serviceName: string; taxableValue: number; gstRate: number;
      cgst: number; sgst: number; igst: number; totalTax: number;
    }> = {};

    orders.forEach(o => {
      const orderSubTotal = o.subTotal || 0;
      const orderTax = o.taxAmount || 0;

      o.orderItems.forEach(item => {
        if (item.product?.productType !== 'SERVICE') return;

        const sac = item.product?.sacCode || 'NA';
        const key = `${sac}|${item.product?.id}`;
        if (!sacMap[key]) {
          sacMap[key] = { sacCode: sac, serviceName: item.product?.name || 'Service', taxableValue: 0, gstRate: item.product?.taxPercent || 0, cgst: 0, sgst: 0, igst: 0, totalTax: 0 };
        }

        const lineSubtotal = (item.quantity || 0) * (item.price || 0);
        const lineTax = typeof item.taxAmount === 'number' && item.taxAmount > 0
          ? item.taxAmount
          : (orderSubTotal > 0 ? (lineSubtotal / orderSubTotal) * orderTax : 0);
        const split = splitGstAmount(lineTax, o.stateOfSupply, sellerStates.get(o.franchiseId) ?? null);

        sacMap[key].taxableValue += lineSubtotal;
        sacMap[key].cgst += split.cgst;
        sacMap[key].sgst += split.sgst;
        sacMap[key].igst += split.igst;
        sacMap[key].totalTax += lineTax;
      });
    });

    let rows = Object.values(sacMap);
    if (gstRate !== undefined && !Number.isNaN(gstRate)) {
      rows = rows.filter((r) => r.gstRate === gstRate);
    }

    return rows.map(r => ({
      sacCode: r.sacCode,
      serviceName: r.serviceName,
      taxableValue: Number(r.taxableValue.toFixed(2)),
      gstRate: r.gstRate,
      cgst: Number(r.cgst.toFixed(2)),
      sgst: Number(r.sgst.toFixed(2)),
      igst: Number(r.igst.toFixed(2)),
      totalTax: Number(r.totalTax.toFixed(2))
    }));
  }

  static async getItemDiscountReportData(franchiseIdOrFilters?: any, startDateParam?: string, endDateParam?: string) {
    const { franchiseId, startDate, endDate } = normalizeReportFilters(franchiseIdOrFilters, startDateParam, endDateParam);
    const { start, end } = parseInclusiveDates(startDate, endDate);
    const dateFilter = (start || end) ? {
      createdAt: {
        ...(start ? { gte: start } : {}),
        ...(end ? { lte: end } : {})
      }
    } : {};

    const [orders, returnOrders] = await Promise.all([
      prisma.order.findMany({
        where: finalSaleWhere({
          ...(franchiseId ? { franchiseId } : {}),
          ...dateFilter
        }),
        include: { orderItems: { include: { product: true } } },
        orderBy: { createdAt: 'desc' }
      }),
      prisma.returnOrder.findMany({
        where: {
          ...(franchiseId ? { franchiseId } : {}),
          status: 'COMPLETED' as any,
          ...dateFilter
        },
        include: { items: true }
      })
    ]);

    interface ItemAgg {
      itemId: string;
      itemName: string;
      totalSales: number;
      discountAmount: number;
      totalQtySold: number;
    }

    const itemMap: Record<string, ItemAgg> = {};

    orders.forEach(o => {
      const orderGross = o.orderItems.reduce((sum, item) => sum + (item.quantity || 0) * (item.price || 0), 0);
      
      let lineDiscountsSum = 0;
      const lineDetails = o.orderItems.map(item => {
        const gross = (item.quantity || 0) * (item.price || 0);
        const lineDisc = gross * ((item.discountPct || 0) / 100);
        lineDiscountsSum += lineDisc;
        return { item, gross, lineDisc };
      });

      const orderHeaderDiscount = o.discountAmount || 0;
      const excessOrderDiscount = Math.max(0, orderHeaderDiscount - lineDiscountsSum);

      lineDetails.forEach(({ item, gross, lineDisc }) => {
        const id = item.productId || 'unknown';
        const name = item.product?.name || item.productId || 'Unknown Item';

        let itemDisc = lineDisc;
        if (excessOrderDiscount > 0 && orderGross > 0) {
          itemDisc += excessOrderDiscount * (gross / orderGross);
        }

        if (!itemMap[id]) {
          itemMap[id] = {
            itemId: id,
            itemName: name,
            totalSales: 0,
            discountAmount: 0,
            totalQtySold: 0
          };
        }

        itemMap[id].totalSales += gross;
        itemMap[id].discountAmount += itemDisc;
        itemMap[id].totalQtySold += (item.quantity || 0);
      });
    });

    returnOrders.forEach(ret => {
      ret.items.forEach(rItem => {
        const id = rItem.productId;
        if (id && itemMap[id]) {
          const retQty = rItem.quantity || 0;
          const retRate = rItem.rate || 0;
          const retGross = retQty * retRate;
          const retDisc = rItem.discountAmount || 0;

          itemMap[id].totalSales = Math.max(0, itemMap[id].totalSales - retGross);
          itemMap[id].discountAmount = Math.max(0, itemMap[id].discountAmount - retDisc);
          itemMap[id].totalQtySold = Math.max(0, itemMap[id].totalQtySold - retQty);
        }
      });
    });

    const data = Object.values(itemMap)
      .filter(r => r.discountAmount > 0.0001)
      .map(r => {
        const totalSales = Number(r.totalSales.toFixed(2));
        const discountAmount = Number(r.discountAmount.toFixed(2));
        const netAmount = Number(Math.max(0, totalSales - discountAmount).toFixed(2));
        const discountPct = totalSales > 0 ? Number(((discountAmount / totalSales) * 100).toFixed(2)) : 0;

        return {
          itemId: r.itemId,
          itemName: r.itemName,
          totalSales,
          discountAmount,
          discountPct,
          netAmount,
          totalQtySold: Number(r.totalQtySold.toFixed(2)),
          totalSaleQty: Number(r.totalQtySold.toFixed(2)),
          totalSaleAmount: totalSales,
          totalDiscountAmount: discountAmount
        };
      });

    const totalDiscount = Number(data.reduce((s, r) => s + r.discountAmount, 0).toFixed(2));

    return { data, totalDiscount };
  }

  static async getSalePurchaseByCategoryData(franchiseIdOrFilters?: any, startDateParam?: string, endDateParam?: string, categoryParam?: string): Promise<any> {
    const { franchiseId, startDate, endDate, category: filterCategory } = normalizeReportFilters(franchiseIdOrFilters, startDateParam, endDateParam, categoryParam);
    const { start, end } = parseInclusiveDates(startDate, endDate);
    const dateFilter = (start || end) ? {
      createdAt: {
        ...(start ? { gte: start } : {}),
        ...(end ? { lte: end } : {})
      }
    } : {};

    const [orders, purchases] = await Promise.all([
      prisma.order.findMany({
        where: {
          ...(franchiseId ? { franchiseId } : {}),
          ...finalSaleWhere(dateFilter)
        },
        include: { orderItems: { include: { product: true } } }
      }),
      prisma.procurementOrder.findMany({
        where: {
          ...(franchiseId ? { franchiseId } : {}),
          status: { notIn: ['CANCELLED'] as any },
          ...dateFilter
        },
        include: {
          poItems: { include: { inventoryItem: true } },
          // Purchase value must reflect what was actually received
          // (GoodsReceiptItem.price), not the PO's ordered price — see
          // getItemWiseProfitLoss for the same fix and rationale.
          goodsReceipts: {
            where: { status: 'COMPLETED' },
            include: { items: { include: { inventoryItem: true } } }
          }
        }
      })
    ]);

    interface CategoryAgg {
      category: string;
      categoryName: string;
      saleQty: number;
      saleQuantity: number;
      saleAmount: number;
      purchaseQty: number;
      purchaseQuantity: number;
      purchaseAmount: number;
      grossMargin: number;
    }

    const categoryMap: Record<string, CategoryAgg> = {};

    const getOrCreate = (cat: string) => {
      const key = cat || 'Uncategorized';
      if (!categoryMap[key]) {
        categoryMap[key] = {
          category: key,
          categoryName: key,
          saleQty: 0,
          saleQuantity: 0,
          saleAmount: 0,
          purchaseQty: 0,
          purchaseQuantity: 0,
          purchaseAmount: 0,
          grossMargin: 0
        };
      }
      return categoryMap[key];
    };

    orders.forEach(o => {
      o.orderItems.forEach(item => {
        const cat = item.product?.category || 'Uncategorized';
        if (filterCategory && cat.toLowerCase() !== filterCategory.toLowerCase()) return;
        const agg = getOrCreate(cat);
        const qty = item.quantity || 0;
        const amt = item.totalAmount || (qty * (item.price || 0));
        agg.saleQty += qty;
        agg.saleQuantity += qty;
        agg.saleAmount += amt;
      });
    });

    purchases.forEach(p => {
      p.goodsReceipts.forEach(grn => {
        grn.items.forEach(item => {
          if (!item.acceptedQty) return;
          const poItem = p.poItems.find(pi => pi.inventoryItemId === item.materialId);
          const cat = item.inventoryItem?.category || poItem?.inventoryItem?.category || 'Uncategorized';
          if (filterCategory && cat.toLowerCase() !== filterCategory.toLowerCase()) return;
          const agg = getOrCreate(cat);
          const qty = item.acceptedQty || 0;
          const amt = qty * (item.price || 0);
          agg.purchaseQty += qty;
          agg.purchaseQuantity += qty;
          agg.purchaseAmount += amt;
        });
      });
    });

    const data = Object.values(categoryMap).map(r => ({
      ...r,
      saleQty: Number(r.saleQty.toFixed(2)),
      saleQuantity: Number(r.saleQuantity.toFixed(2)),
      saleAmount: Number(r.saleAmount.toFixed(2)),
      purchaseQty: Number(r.purchaseQty.toFixed(2)),
      purchaseQuantity: Number(r.purchaseQuantity.toFixed(2)),
      purchaseAmount: Number(r.purchaseAmount.toFixed(2)),
      grossMargin: Number((r.saleAmount - r.purchaseAmount).toFixed(2))
    }));

    const totalSaleQty = data.reduce((s, r) => s + r.saleQty, 0);
    const totalSaleAmount = data.reduce((s, r) => s + r.saleAmount, 0);
    const totalPurchaseQty = data.reduce((s, r) => s + r.purchaseQty, 0);
    const totalPurchaseAmount = data.reduce((s, r) => s + r.purchaseAmount, 0);

    const summary = {
      totalSaleQty: Number(totalSaleQty.toFixed(2)),
      totalSaleQuantity: Number(totalSaleQty.toFixed(2)),
      totalSaleAmount: Number(totalSaleAmount.toFixed(2)),
      totalPurchaseQty: Number(totalPurchaseQty.toFixed(2)),
      totalPurchaseQuantity: Number(totalPurchaseQty.toFixed(2)),
      totalPurchaseAmount: Number(totalPurchaseAmount.toFixed(2)),
      totalGrossMargin: Number((totalSaleAmount - totalPurchaseAmount).toFixed(2)),
      categoryCount: data.length
    };

    const result: any = data;
    result.summary = summary;
    result.categories = data;
    result.data = data;

    return result;
  }

  static async getStockByCategoryData(franchiseIdOrFilters?: any, categoryParam?: string): Promise<any> {
    let franchiseId: string | undefined;
    let category: string | undefined;
    let search: string | undefined;

    if (typeof franchiseIdOrFilters === 'object' && franchiseIdOrFilters !== null) {
      franchiseId = franchiseIdOrFilters.franchiseId;
      category = franchiseIdOrFilters.category || categoryParam;
      search = franchiseIdOrFilters.search || franchiseIdOrFilters.q;
    } else {
      franchiseId = franchiseIdOrFilters;
      category = categoryParam;
    }

    const where: any = { isActive: true };
    if (franchiseId) {
      Object.assign(where, await scopeWhere(prisma, franchiseId));
    }
    if (category && category !== 'ALL' && category !== '') {
      where.category = category.toUpperCase();
    }
    if (search) {
      where.AND = [
        ...(where.AND || []),
        {
          OR: [
            { name: { contains: search, mode: 'insensitive' } },
            { sku: { contains: search, mode: 'insensitive' } },
            { category: { contains: search, mode: 'insensitive' } }
          ]
        }
      ];
    }

    const items = await prisma.inventoryItem.findMany({
      where,
      orderBy: { category: 'asc' }
    });

    interface CatAgg {
      category: string;
      categoryName: string;
      itemCount: number;
      totalItem: number;
      totalItems: number;
      uniqueItemCount: number;
      totalStock: number;
      stockQuantity: number;
      totalValue: number;
      stockValue: number;
    }

    const categoryMap: Record<string, CatAgg> = {};

    items.forEach(item => {
      const cat = item.category || 'Uncategorized';
      if (!categoryMap[cat]) {
        categoryMap[cat] = {
          category: cat,
          categoryName: cat,
          itemCount: 0,
          totalItem: 0,
          totalItems: 0,
          uniqueItemCount: 0,
          totalStock: 0,
          stockQuantity: 0,
          totalValue: 0,
          stockValue: 0
        };
      }
      const currentStock = item.currentStock || 0;
      const costPrice = item.costPrice || 0;
      categoryMap[cat].itemCount += 1;
      categoryMap[cat].totalItem += 1;
      categoryMap[cat].totalItems += 1;
      categoryMap[cat].uniqueItemCount += 1;
      categoryMap[cat].totalStock += currentStock;
      categoryMap[cat].stockQuantity += currentStock;
      categoryMap[cat].totalValue += currentStock * costPrice;
      categoryMap[cat].stockValue += currentStock * costPrice;
    });

    const data = Object.values(categoryMap).map(r => ({
      ...r,
      totalStock: Number(r.totalStock.toFixed(2)),
      stockQuantity: Number(r.stockQuantity.toFixed(2)),
      totalValue: Number(r.totalValue.toFixed(2)),
      stockValue: Number(r.stockValue.toFixed(2))
    }));

    const totalItem = items.length;
    const totalStock = data.reduce((s, r) => s + r.totalStock, 0);
    const totalValue = data.reduce((s, r) => s + r.totalValue, 0);

    const summary = {
      totalItem,
      totalItems: totalItem,
      totalItemCount: totalItem,
      uniqueItemCount: totalItem,
      itemCount: totalItem,
      totalStock: Number(totalStock.toFixed(2)),
      totalStockQuantity: Number(totalStock.toFixed(2)),
      stockQuantity: Number(totalStock.toFixed(2)),
      totalValue: Number(totalValue.toFixed(2)),
      totalStockValue: Number(totalValue.toFixed(2)),
      stockValue: Number(totalValue.toFixed(2)),
      categoryCount: data.length
    };

    const result: any = data;
    result.summary = summary;
    result.categories = data;
    result.data = data;

    return result;
  }

  static async getExpensesReportData(franchiseIdOrFilters?: any, startDateParam?: string, endDateParam?: string, categoryParam?: string) {
    const { franchiseId, startDate, endDate, category } = normalizeReportFilters(franchiseIdOrFilters, startDateParam, endDateParam, categoryParam);
    const { start, end } = parseInclusiveDates(startDate, endDate);
    const where: any = {
      ...(franchiseId ? { franchiseId } : {}),
      isCancelled: false
    };
    if (start || end) {
      where.date = {
        ...(start ? { gte: start } : {}),
        ...(end ? { lte: end } : {})
      };
    }
    if (category) where.category = category;

    const expenses = await prisma.expense.findMany({
      where,
      include: { account: true },
      orderBy: { date: 'desc' }
    });

    const categoryMap: Record<string, { category: string; count: number; totalAmount: number; paidAmount: number; unpaidAmount: number }> = {};

    expenses.forEach(e => {
      const cat = e.category || 'GENERAL';
      if (!categoryMap[cat]) categoryMap[cat] = { category: cat, count: 0, totalAmount: 0, paidAmount: 0, unpaidAmount: 0 };
      categoryMap[cat].count += 1;
      categoryMap[cat].totalAmount += e.amount;
      categoryMap[cat].paidAmount += e.paidAmount || 0;
      categoryMap[cat].unpaidAmount += e.amount - (e.paidAmount || 0);
    });

    const totalAmount = expenses.reduce((s, e) => s + e.amount, 0);
    const totalPaid = expenses.reduce((s, e) => s + (e.paidAmount || 0), 0);

    return {
      expenses,
      categoryBreakdown: Object.values(categoryMap),
      summary: {
        totalExpenses: Number(totalAmount.toFixed(2)),
        totalPaid: Number(totalPaid.toFixed(2)),
        totalUnpaid: Number((totalAmount - totalPaid).toFixed(2)),
        count: expenses.length
      }
    };
  }

  static async getExpenseCategoryReportData(franchiseIdOrFilters?: any, startDateParam?: string, endDateParam?: string) {
    return this.getExpensesReportData(franchiseIdOrFilters, startDateParam, endDateParam);
  }

  static async getExpenseItemReportData(franchiseIdOrFilters?: any, startDateParam?: string, endDateParam?: string, categoryParam?: string) {
    const { franchiseId, startDate, endDate, category } = normalizeReportFilters(franchiseIdOrFilters, startDateParam, endDateParam, categoryParam);
    const { start, end } = parseInclusiveDates(startDate, endDate);
    const where: any = {
      ...(franchiseId ? { franchiseId } : {}),
      isCancelled: false,
      purchaseOrderId: { not: null }
    };
    if (start || end) {
      where.date = {
        ...(start ? { gte: start } : {}),
        ...(end ? { lte: end } : {})
      };
    }
    if (category) where.category = category;

    const expenses = await prisma.expense.findMany({
      where,
      include: {
        purchaseOrder: {
          include: {
            poItems: { include: { inventoryItem: true } }
          }
        }
      },
      orderBy: { date: 'desc' }
    });

    const items: any[] = [];
    for (const exp of expenses) {
      if (exp.purchaseOrder && (exp.purchaseOrder as any).poItems) {
        for (const item of (exp.purchaseOrder as any).poItems) {
          items.push({
            id: item.id || Math.random().toString(),
            date: exp.date,
            expenseNumber: exp.expenseNumber,
            category: exp.category,
            expenseItem: item.inventoryItem?.name || item.itemName || 'Unknown Item',
            quantity: item.quantity,
            unitRate: item.price,
            amount: item.total || (item.quantity * item.price)
          });
        }
      }
    }

    return { expenses: items };
  }

  static async getSalePurchaseByPartyGroupData(franchiseId: string, startDate?: string, endDate?: string) {
    const parties = await this.getSalePurchaseByParty({
      franchiseId,
      startDate: startDate ? new Date(startDate) : undefined,
      endDate: endDate ? new Date(endDate) : undefined
    });

    // Grouped by the authoritative ResolvedPartyType each party row already
    // carries (not a re-derived label) — a Vendor's purchase can no longer
    // land in the "Franchises" bucket the way it did before getSalePurchaseByParty
    // itself was fixed to key by id+type instead of name.
    const groupMap: Record<string, { groupName: string; totalSale: number; totalPurchase: number; net: number }> = {};
    const getGroup = (partyType: ResolvedPartyType) => {
      const name = partyTypeGroupLabel(partyType);
      if (!groupMap[name]) groupMap[name] = { groupName: name, totalSale: 0, totalPurchase: 0, net: 0 };
      return groupMap[name];
    };

    for (const party of parties) {
      const group = getGroup(party.partyType);
      group.totalSale += party.totalSale;
      group.totalPurchase += party.totalPurchase;
      group.net += party.net;
    }

    return Object.values(groupMap)
      .map(g => ({ groupName: g.groupName, totalSale: roundCents(g.totalSale), totalPurchase: roundCents(g.totalPurchase), net: roundCents(g.net) }))
      .filter(r => r.totalSale !== 0 || r.totalPurchase !== 0);
  }

  /**
   * Receivables side of getAllPartiesData (CUSTOMER/DEALER/FRANCHISE) — real
   * outstanding balance summed per party from actual Tax Invoices (Order+
   * Invoice+Payment), NOT CustomerLedger. Deliberately not ledger-sourced:
   * POSService.checkout and the fixed FinanceService.createInvoice never
   * reliably post SALE/PAYMENT ledger entries for every flow (see
   * CustomerService.getOutstandingBalances, which this generalizes to
   * DEALER/FRANCHISE using the same partyType/partyId fields
   * DealerService.getTransactions already keys off).
   *
   * Per-order outstanding = order.totalAmount − Σ(non-cancelled
   * Payment.paidAmount for that order/invoice). Orders with no resolvable
   * real party (Walk-in: partyType CUSTOMER with no customerId, or a
   * Dealer/Franchise sale with no partyId) are excluded — there is no real
   * debtor identity to attach that balance to, and lumping every Walk-in
   * sale into one shared fake "Walk-in Customer" bucket would mix unrelated
   * people's debts. In practice this exclusion is close to a no-op: POS
   * checkout (the only flow that creates Walk-in orders) always writes
   * paymentStatus: 'PAID', so a real unpaid Walk-in balance should not occur
   * — see PosService.checkout.
   */
  private static async getPartyReceivables(params: {
    franchiseId?: string;
    dateFilter: any;
    partyType?: 'CUSTOMER' | 'DEALER' | 'FRANCHISE';
  }): Promise<Array<{ id: string; partyType: string; name: string; email: string | null; phone: string | null; currentBalance: number; creditLimit: number | null }>> {
    const { franchiseId, dateFilter, partyType } = params;

    const orders = await prisma.order.findMany({
      where: {
        status: { not: 'CANCELLED' },
        ...(franchiseId ? { franchiseId } : {}),
        ...dateFilter
      },
      select: {
        partyType: true,
        partyId: true,
        customerId: true,
        totalAmount: true,
        payments: { select: { paidAmount: true, isCancelled: true, status: true } },
        // See sumOrderPaidWithAllocations — a multi-invoice receipt's share
        // of this order lives here, not in `payments` (that Payment's
        // orderId is null), and was previously invisible to this aggregate,
        // which could leave an already-fully-paid invoice showing as due.
        invoice: { select: { allocations: { select: { amount: true, payment: { select: { status: true, isCancelled: true } } } } } }
      }
    });

    // key = `${partyType}:${partyId}`
    const balances = new Map<string, number>();
    for (const o of orders) {
      const resolvedType = o.partyType || 'CUSTOMER';
      const resolvedId = resolvedType === 'CUSTOMER' ? o.customerId : o.partyId;
      if (!resolvedId) continue; // No real master-table row for this party (Walk-in etc) — not trackable.
      if (partyType && resolvedType !== partyType) continue;

      const paid = this.sumOrderPaidWithAllocations(
        o.payments,
        o.invoice?.allocations,
        (p) => !p.isCancelled && p.status !== 'CANCELLED'
      );
      const due = (o.totalAmount || 0) - paid;
      if (due <= 0.01) continue; // Fully-paid (or overpaid, which the createPayment guard should prevent) — nothing outstanding.

      const key = `${resolvedType}:${resolvedId}`;
      balances.set(key, (balances.get(key) || 0) + due);
    }

    if (balances.size === 0) return [];

    const customerIds: string[] = [];
    const dealerIds: string[] = [];
    const franchiseIds: string[] = [];
    for (const key of balances.keys()) {
      const [pt, id] = key.split(':');
      if (pt === 'CUSTOMER') customerIds.push(id);
      else if (pt === 'DEALER') dealerIds.push(id);
      else if (pt === 'FRANCHISE') franchiseIds.push(id);
    }

    // Empty `in: []` simply returns no rows in Prisma — always issuing all
    // three queries (instead of conditionally skipping empty id lists) keeps
    // the return types uniform, which is what lets TS infer the Map
    // constructions below correctly.
    const [customers, dealers, franchises] = await Promise.all([
      prisma.customer.findMany({ where: { id: { in: customerIds } } }),
      prisma.dealer.findMany({ where: { id: { in: dealerIds } } }),
      prisma.franchise.findMany({ where: { id: { in: franchiseIds } } })
    ]);
    const customerMap = new Map(customers.map((c) => [c.id, c] as const));
    const dealerMap = new Map(dealers.map((d) => [d.id, d] as const));
    const franchiseMap = new Map(franchises.map((f) => [f.id, f] as const));

    const rows: Array<{ id: string; partyType: string; name: string; email: string | null; phone: string | null; currentBalance: number; creditLimit: number | null }> = [];
    for (const [key, balance] of balances.entries()) {
      const [pt, id] = key.split(':');
      if (pt === 'CUSTOMER') {
        const c = customerMap.get(id);
        if (!c) continue; // Customer record no longer exists — skip rather than show an orphaned row.
        rows.push({ id, partyType: pt, name: c.name, email: c.email, phone: c.phone, currentBalance: Number(balance.toFixed(2)), creditLimit: c.creditLimit ?? null });
      } else if (pt === 'DEALER') {
        const d = dealerMap.get(id);
        if (!d) continue;
        // Dealer has no creditLimit column in the schema — return null rather
        // than fabricating a value (Customer/Franchise both have a real one).
        rows.push({ id, partyType: pt, name: d.name, email: d.email, phone: d.phone, currentBalance: Number(balance.toFixed(2)), creditLimit: null });
      } else if (pt === 'FRANCHISE') {
        const f = franchiseMap.get(id);
        if (!f) continue;
        rows.push({ id, partyType: pt, name: f.name, email: null, phone: f.contactNum, currentBalance: Number(balance.toFixed(2)), creditLimit: f.creditLimit ?? null });
      }
    }

    return rows;
  }

  /**
   * Receivables drill-down: every individual invoice (Order+Payment) for one
   * CUSTOMER/DEALER/FRANCHISE party, not just the aggregate getPartyReceivables
   * returns. Same outstanding-balance formula (order.totalAmount − Σ
   * non-cancelled Payment.paidAmount) applied per-order instead of summed
   * across orders, so a paid-off invoice and a still-outstanding one for the
   * same party are both visible with their own status. Each invoice also
   * carries its full payment history (including cancelled payments, flagged
   * via isCancelled, for traceability) — paymentNumber/date/method/account
   * are all real Payment/Account fields, never a raw id. Read-only —
   * touches no Payment/Order rows.
   */
  static async getPartyInvoices(params: {
    franchiseId?: string;
    partyType: 'CUSTOMER' | 'DEALER' | 'FRANCHISE';
    partyId: string;
  }) {
    const { franchiseId, partyType, partyId } = params;
    const idFilter = partyType === 'CUSTOMER'
      ? { customerId: partyId }
      : { partyId, partyType: partyType as any };

    const orders = await prisma.order.findMany({
      where: {
        status: { not: 'CANCELLED' },
        ...(franchiseId ? { franchiseId } : {}),
        ...idFilter
      },
      include: {
        payments: { include: { account: true }, orderBy: { createdAt: 'asc' } },
        // A multi-invoice receipt's share of this order lives here, not in
        // `payments` (that Payment's orderId is null) — see
        // sumOrderPaidWithAllocations. Also merged into the returned
        // `payments` history below so it's visible there too, not just in
        // the paid/balance/status summary.
        invoice: { select: { allocations: { include: { payment: { include: { account: true } } } } } }
      },
      orderBy: { createdAt: 'desc' }
    });

    return orders.map((o) => {
      const isValid = (p: { isCancelled: boolean; status: string }) => !p.isCancelled && p.status !== 'CANCELLED';
      const paid = Number(
        this.sumOrderPaidWithAllocations(o.payments, o.invoice?.allocations, isValid).toFixed(2)
      );
      const rawBalance = Number(((o.totalAmount || 0) - paid).toFixed(2));
      const balance = rawBalance < 0 ? 0 : rawBalance;
      const status: 'PAID' | 'PARTIAL' | 'UNPAID' = balance <= 0.01 ? 'PAID' : (paid > 0 ? 'PARTIAL' : 'UNPAID');

      const allocationPaymentRows = (o.invoice?.allocations || []).map((a) => ({
        paymentNumber: a.payment.paymentNumber || '—',
        date: a.payment.createdAt,
        method: a.payment.paymentMode,
        account: a.payment.account?.name || 'Unknown',
        amount: a.amount,
        isCancelled: a.payment.isCancelled,
        status: a.payment.status
      }));

      return {
        orderId: o.id, // Internal key only — never render this in the UI, render invoiceNumber instead.
        invoiceNumber: o.invoiceNum,
        createdAt: o.createdAt,
        invoiceTotal: o.totalAmount,
        paidAmount: paid,
        balance,
        status,
        payments: [
          ...o.payments.map((p) => ({
            paymentNumber: p.paymentNumber || '—',
            date: p.createdAt,
            method: p.paymentMode,
            account: p.account?.name || 'Unknown',
            amount: p.paidAmount,
            isCancelled: p.isCancelled,
            status: p.status
          })),
          ...allocationPaymentRows
        ]
      };
    });
  }

  static async getAllPartiesData(
    franchiseId?: string,
    startDate?: string,
    endDate?: string,
    opts?: { partyType?: 'CUSTOMER' | 'DEALER' | 'FRANCHISE' | 'ALL'; search?: string; datasetType?: 'RECEIVABLE' | 'PAYABLE' }
  ) {
    const { start, end } = parseInclusiveDates(startDate, endDate);
    const dateFilter: any = {};
    if (start || end) {
      dateFilter.createdAt = {
        ...(start ? { gte: start } : {}),
        ...(end ? { lte: end } : {})
      };
    }

    const requestedPartyType = opts?.partyType && opts.partyType !== 'ALL' ? opts.partyType : undefined;

    // datasetType is an explicit, required-in-practice partition between the
    // Receivables view (CUSTOMER/DEALER/FRANCHISE only — Vendor must NEVER
    // appear here, even under "All Party Types") and the Payables view
    // (VENDOR only). This is a query-layer constraint, not a downstream
    // balance-sign heuristic: previously "All Party Types" on the
    // Receivables page sent no partyType at all, which fell through to the
    // same "give me everything" default the generic Reports > All Parties
    // page relies on — so a Vendor with a positive ledger balance leaked
    // into the Receivables table. Reports > All Parties (the only caller
    // that omits datasetType) still gets the original combined
    // customers+vendors dataset, unchanged.
    const includeReceivables = opts?.datasetType !== 'PAYABLE';
    // HQ and each branch have their own vendors.
    const vendorsOfBooks = franchiseId ? { franchiseId: franchiseId === (await FranchiseService.getHqFranchiseOrNull())?.id ? null : franchiseId } : {};
    const includeVendors = opts?.datasetType !== 'RECEIVABLE' && !requestedPartyType;

    const [receivableRows, vendors] = await Promise.all([
      includeReceivables
        ? this.getPartyReceivables({ franchiseId, dateFilter, partyType: requestedPartyType })
        : Promise.resolve([]),
      includeVendors
        ? prisma.vendor.findMany({ where: vendorsOfBooks, include: { ledgerEntries: { where: dateFilter } } })
        : Promise.resolve([])
    ]);

    const [upcountry, whiteLabel] = await Promise.all([
      prisma.franchise.findMany({ where: { isUpcountry: true }, select: { id: true } }),
      prisma.customer.findMany({ where: { isWhiteLabel: true }, select: { id: true } }),
    ]);
    const marks = new Map([...upcountry.map(f => [f.id, 'UPCOUNTRY_FRANCHISE'] as const), ...whiteLabel.map(c => [c.id, 'WHITE_LABEL'] as const)]);
    const parties: any[] = receivableRows.map((r) => ({
      id: r.id,
      partyType: r.partyType,
      partyMark: marks.get(r.id) ?? null,
      name: r.name,
      email: r.email,
      phone: r.phone,
      currentBalance: r.currentBalance,
      creditLimit: r.creditLimit
    }));

    vendors.forEach((v: any) => {
      const currentBalance = v.ledgerEntries.reduce((sum: number, entry: any) => {
        if (entry.type === 'CREDIT') return sum - entry.amount;
        if (entry.type === 'DEBIT') return sum + entry.amount;
        return sum;
      }, 0);

      parties.push({
        id: v.id,
        partyType: 'VENDOR',
        name: v.name,
        email: v.email,
        phone: v.contact,
        currentBalance,
        creditLimit: v.creditLimit
      });
    });

    const search = opts?.search?.trim().toLowerCase();
    const filtered = search
      ? parties.filter((p) =>
        (p.name || '').toLowerCase().includes(search) ||
        (p.phone || '').toLowerCase().includes(search) ||
        (p.email || '').toLowerCase().includes(search)
      )
      : parties;

    return filtered.sort((a, b) => a.name.localeCompare(b.name));
  }

  static async getSalePurchaseByItemData(franchiseIdOrFilters?: any, startDateParam?: string, endDateParam?: string): Promise<any> {
    const { franchiseId, startDate, endDate } = normalizeReportFilters(franchiseIdOrFilters, startDateParam, endDateParam);
    const { start, end } = parseInclusiveDates(startDate, endDate);
    const dateFilter = (start || end) ? {
      createdAt: {
        ...(start ? { gte: start } : {}),
        ...(end ? { lte: end } : {})
      }
    } : {};

    const [orders, purchases] = await Promise.all([
      prisma.order.findMany({
        where: {
          ...(franchiseId ? { franchiseId } : {}),
          ...finalSaleWhere(dateFilter)
        },
        include: { orderItems: { include: { product: true } } }
      }),
      prisma.procurementOrder.findMany({
        where: {
          ...(franchiseId ? { franchiseId } : {}),
          status: { notIn: ['CANCELLED'] as any },
          ...dateFilter
        },
        include: {
          poItems: { include: { inventoryItem: true } },
          // Purchase value must reflect what was actually received
          // (GoodsReceiptItem.price), not the PO's ordered price — see
          // getItemWiseProfitLoss for the same fix and rationale.
          goodsReceipts: {
            where: { status: 'COMPLETED' },
            include: { items: { include: { inventoryItem: true } } }
          }
        }
      })
    ]);

    const itemMap: Record<string, { itemName: string; category: string; saleQty: number; saleQuantity: number; saleAmount: number; purchaseQty: number; purchaseQuantity: number; purchaseAmount: number; grossMargin: number }> = {};

    orders.forEach(o => {
      o.orderItems.forEach(item => {
        const name = item.product?.name || 'Unknown Item';
        const category = item.product?.category || 'General';
        if (!itemMap[name]) {
          itemMap[name] = {
            itemName: name,
            category,
            saleQty: 0,
            saleQuantity: 0,
            saleAmount: 0,
            purchaseQty: 0,
            purchaseQuantity: 0,
            purchaseAmount: 0,
            grossMargin: 0
          };
        }
        const qty = item.quantity || 0;
        const amt = item.totalAmount || (qty * (item.price || 0));
        itemMap[name].saleQty += qty;
        itemMap[name].saleQuantity += qty;
        itemMap[name].saleAmount += amt;
      });
    });

    purchases.forEach(p => {
      p.goodsReceipts.forEach(grn => {
        grn.items.forEach(item => {
          if (!item.acceptedQty) return;
          const poItem = p.poItems.find(pi => pi.inventoryItemId === item.materialId);
          const name = item.inventoryItem?.name || poItem?.itemName || 'Unknown Item';
          const category = item.inventoryItem?.category || poItem?.inventoryItem?.category || 'Raw Material';
          if (!itemMap[name]) {
            itemMap[name] = {
              itemName: name,
              category,
              saleQty: 0,
              saleQuantity: 0,
              saleAmount: 0,
              purchaseQty: 0,
              purchaseQuantity: 0,
              purchaseAmount: 0,
              grossMargin: 0
            };
          }
          const qty = item.acceptedQty || 0;
          const amt = qty * (item.price || 0);
          itemMap[name].purchaseQty += qty;
          itemMap[name].purchaseQuantity += qty;
          itemMap[name].purchaseAmount += amt;
        });
      });
    });

    const data = Object.values(itemMap).map(r => ({
      ...r,
      saleQty: Number(r.saleQty.toFixed(2)),
      saleQuantity: Number(r.saleQuantity.toFixed(2)),
      saleAmount: Number(r.saleAmount.toFixed(2)),
      purchaseQty: Number(r.purchaseQty.toFixed(2)),
      purchaseQuantity: Number(r.purchaseQuantity.toFixed(2)),
      purchaseAmount: Number(r.purchaseAmount.toFixed(2)),
      grossMargin: Number((r.saleAmount - r.purchaseAmount).toFixed(2))
    }));

    const totalSaleQty = data.reduce((s, r) => s + r.saleQty, 0);
    const totalSaleAmount = data.reduce((s, r) => s + r.saleAmount, 0);
    const totalPurchaseQty = data.reduce((s, r) => s + r.purchaseQty, 0);
    const totalPurchaseAmount = data.reduce((s, r) => s + r.purchaseAmount, 0);

    const summary = {
      totalSaleQty: Number(totalSaleQty.toFixed(2)),
      totalSaleQuantity: Number(totalSaleQty.toFixed(2)),
      totalSaleAmount: Number(totalSaleAmount.toFixed(2)),
      totalPurchaseQty: Number(totalPurchaseQty.toFixed(2)),
      totalPurchaseQuantity: Number(totalPurchaseQty.toFixed(2)),
      totalPurchaseAmount: Number(totalPurchaseAmount.toFixed(2)),
      totalGrossMargin: Number((totalSaleAmount - totalPurchaseAmount).toFixed(2)),
      itemCount: data.length
    };

    const result: any = data;
    result.summary = summary;
    result.items = data;
    result.data = data;

    return result;
  }

  static async getStockSummaryByItemData(franchiseId?: string) {
    const items = await prisma.inventoryItem.findMany({
      where: {
        ...(franchiseId ? { franchiseId } : {}),
        isActive: true
      },
      orderBy: { name: 'asc' }
    });

    return items.map(item => {
      const currentStock = item.currentStock || 0;
      const costPrice = item.costPrice || 0;
      const sellingPrice = item.customerPrice || item.basePrice || 0;
      const stockValue = Number((currentStock * costPrice).toFixed(2));
      const potentialRetailValue = Number((currentStock * sellingPrice).toFixed(2));
      const potentialMargin = Number((potentialRetailValue - stockValue).toFixed(2));

      return {
        id: item.id,
        name: item.name,
        sku: item.sku,
        category: item.category,
        unit: item.unit,
        currentStock,
        minStockLevel: item.minimumStock || 0,
        costPrice,
        sellingPrice,
        stockValue,
        potentialRetailValue,
        potentialMargin,
        status: currentStock <= (item.minimumStock || 0) ? 'LOW_STOCK' : 'ADEQUATE'
      };
    });
  }

  static async getProductionReportData(franchiseId?: string, startDate?: string, endDate?: string) {
    const where: any = {};
    if (franchiseId) where.franchiseId = franchiseId;
    if (startDate || endDate) {
      where.producedAt = {
        ...(startDate ? { gte: new Date(startDate) } : {}),
        ...(endDate ? { lte: new Date(endDate) } : {})
      };
    }

    const productions = await prisma.production.findMany({
      where,
      include: {
        recipe: { include: { product: true } },
        operator: { include: { user: { select: { id: true, fullName: true, email: true } } } }
      },
      orderBy: { producedAt: 'desc' }
    });

    const totalBatches = productions.length;
    const completedBatches = productions.filter(p => p.status === 'COMPLETED').length;
    const inProgressBatches = productions.filter(p => p.status === 'IN_PROGRESS' || p.status === 'PENDING').length;
    const totalYieldQty = productions.reduce((s, p) => s + (p.actualYield || p.quantity || 0), 0);

    return {
      summary: {
        totalBatches,
        completedBatches,
        inProgressBatches,
        totalYieldQty: Number(totalYieldQty.toFixed(2))
      },
      productions
    };
  }

  static async getInventoryLedgerReportData(
    franchiseId?: string,
    itemId?: string,
    startDate?: string | Date,
    endDate?: string | Date,
    page?: number,
    pageSize?: number
  ) {
    const where: any = {};
    if (franchiseId) {
      where.item = { franchiseId };
    }
    if (itemId) {
      where.itemId = itemId;
    }
    if (startDate || endDate) {
      where.createdAt = {
        ...(startDate ? { gte: new Date(startDate) } : {}),
        ...(endDate ? { lte: new Date(endDate) } : {})
      };
    }

    const total = await prisma.stockMovement.count({ where });

    const movements = await prisma.stockMovement.findMany({
      where,
      include: {
        item: { select: { id: true, name: true, sku: true, unit: true, category: true, costPrice: true, currentStock: true } },
        warehouse: { select: { id: true, name: true } }
      },
      orderBy: { createdAt: 'desc' },
      ...(page && pageSize ? {
        skip: (page - 1) * pageSize,
        take: pageSize
      } : {})
    });

    const data = movements.map(m => {
      const unitCost = m.item?.costPrice || 0;
      const qtyIn = m.quantity > 0 ? m.quantity : 0;
      const qtyOut = m.quantity < 0 ? Math.abs(m.quantity) : 0;
      const totalCostIn = Number((qtyIn * unitCost).toFixed(2));
      const totalCostOut = Number((qtyOut * unitCost).toFixed(2));
      const valuationImpact = Number((m.quantity * unitCost).toFixed(2));
      const runningStock = m.item?.currentStock || 0;
      const runningStockValue = Number((runningStock * unitCost).toFixed(2));

      return {
        id: m.id,
        date: m.createdAt,
        itemName: m.item?.name || 'Unknown',
        sku: m.item?.sku,
        category: m.item?.category,
        movementType: m.movementType,
        quantity: m.quantity,
        quantityIn: qtyIn,
        quantityOut: qtyOut,
        baseQty: m.baseQty,
        unit: m.item?.unit,
        unitCost: Number(unitCost.toFixed(2)),
        totalCostIn,
        totalCostOut,
        valuationImpact,
        runningStock,
        runningStockValue,
        referenceType: m.referenceType,
        referenceId: m.referenceId,
        batchNumber: m.referenceId || '—',
        note: m.note,
        warehouseName: m.warehouse?.name || 'Central',
        performedBy: m.createdBy || 'System'
      };
    });

    if (page && pageSize) {
      return {
        data,
        total,
        page,
        pageSize,
        totalPages: Math.ceil(total / pageSize)
      };
    }

    return data;
  }

  static async getSaleOrdersReportData(filters: { franchiseId?: string; startDate?: string; endDate?: string; status?: string; search?: string; customerId?: string }) {
    const { start, end } = parseInclusiveDates(filters.startDate, filters.endDate);

    const where: any = {};
    if (filters.status && filters.status !== 'ALL' && filters.status !== '') {
      where.status = filters.status;
    }
    if (filters.customerId) {
      where.customerId = filters.customerId;
    }
    if (start || end) {
      where.createdAt = {
        ...(start ? { gte: start } : {}),
        ...(end ? { lte: end } : {})
      };
    }
    if (filters.franchiseId) {
      where.OR = [
        { customer: { franchiseId: filters.franchiseId } },
        { customerId: null }
      ];
    }
    if (filters.search) {
      where.OR = [
        ...(where.OR || []),
        { orderNumber: { contains: filters.search, mode: 'insensitive' } },
        { customerName: { contains: filters.search, mode: 'insensitive' } },
        { customer: { name: { contains: filters.search, mode: 'insensitive' } } }
      ];
    }

    const salesOrders = await prisma.salesOrder.findMany({
      where,
      include: {
        customer: true,
        items: true
      },
      orderBy: { createdAt: 'desc' }
    });

    const sellerStates = await resolveSellerStatesFor(
      salesOrders.map(so => so.customer?.franchiseId || filters.franchiseId).filter(Boolean) as string[]
    );

    let totalSalesOrderValue = 0;
    let totalSubTotal = 0;
    let totalTax = 0;
    let totalDiscount = 0;
    let totalTaxableValue = 0;
    let totalCgst = 0;
    let totalSgst = 0;
    let totalIgst = 0;
    let totalRoundOff = 0;

    let draftOrderCount = 0;
    let pendingOrderCount = 0;
    let confirmedOrderCount = 0;
    let processingOrderCount = 0;
    let shippedOrderCount = 0;
    let deliveredOrderCount = 0;
    let cancelledOrderCount = 0;
    let openOrderCount = 0;

    let confirmedOrderValue = 0;
    let draftOrderValue = 0;
    let cancelledOrderValue = 0;

    const data = salesOrders.map(so => {
      const status = so.status;
      const isCancelled = status === 'CANCELLED';
      const isDraft = status === 'DRAFT';
      const isPending = status === 'PENDING';
      const isConfirmed = status === 'CONFIRMED';
      const isProcessing = status === 'PROCESSING';
      const isShipped = status === 'SHIPPED';
      const isDelivered = status === 'DELIVERED';
      const isOpen = ['CONFIRMED', 'PROCESSING', 'SHIPPED', 'PENDING'].includes(status);

      if (isDraft) draftOrderCount++;
      if (isPending) pendingOrderCount++;
      if (isConfirmed) confirmedOrderCount++;
      if (isProcessing) processingOrderCount++;
      if (isShipped) shippedOrderCount++;
      if (isDelivered) deliveredOrderCount++;
      if (isCancelled) cancelledOrderCount++;
      if (isOpen) openOrderCount++;

      const subTotal = so.subTotal || 0;
      const discountAmount = so.discountAmount || 0;
      const taxableValue = subTotal;
      const taxAmount = so.taxAmount || 0;
      const calculatedTotal = taxableValue + taxAmount;
      const finalTotal = so.totalAmount || calculatedTotal;
      const roundOff = Number((finalTotal - calculatedTotal).toFixed(2));

      const fId = so.customer?.franchiseId || filters.franchiseId;
      const split = splitGstAmount(taxAmount, so.stateOfSupply, (fId ? sellerStates.get(fId) : null) ?? null);

      if (!isCancelled) {
        totalSalesOrderValue += finalTotal;
        totalSubTotal += subTotal;
        totalTaxableValue += taxableValue;
        totalTax += taxAmount;
        totalDiscount += discountAmount;
        totalRoundOff += roundOff;
        totalCgst += split.cgst;
        totalSgst += split.sgst;
        totalIgst += split.igst;
        if (!isDraft && !isPending) {
          confirmedOrderValue += finalTotal;
        }
      } else {
        cancelledOrderValue += finalTotal;
      }

      if (isDraft) {
        draftOrderValue += finalTotal;
      }

      const orderDate = so.orderDate || so.createdAt;

      return {
        id: so.id,
        orderId: so.id,
        salesOrderId: so.id,
        salesOrderNo: so.orderNumber,
        orderNumber: so.orderNumber,
        orderNo: so.orderNumber,
        date: orderDate.toISOString(),
        orderDate: orderDate.toISOString(),
        createdAt: so.createdAt.toISOString(),
        dueDate: so.dueDate ? so.dueDate.toISOString() : null,
        deliveryDate: so.deliveryDate ? so.deliveryDate.toISOString() : null,
        customerName: so.customerName || so.customer?.name || 'Walk-in Customer',
        customer: so.customerName || so.customer?.name || 'Walk-in Customer',
        customerPhone: so.customerPhone || so.customer?.phone || '—',
        customerId: so.customerId,
        status: so.status,
        orderStatus: so.status,
        paymentStatus: so.paymentStatus || 'UNPAID',
        subTotal: Number(subTotal.toFixed(2)),
        taxAmount: Number(taxAmount.toFixed(2)),
        discountAmount: Number(discountAmount.toFixed(2)),
        taxableValue: Number(taxableValue.toFixed(2)),
        cgst: Number(split.cgst.toFixed(2)),
        sgst: Number(split.sgst.toFixed(2)),
        igst: Number(split.igst.toFixed(2)),
        roundOff,
        totalAmount: Number(finalTotal.toFixed(2)),
        amount: Number(finalTotal.toFixed(2)),
        itemCount: so.items.length,
        items: so.items
      };
    });

    const summary = {
      totalOrders: salesOrders.length,
      numberOfOrders: salesOrders.length,
      totalSalesOrderValue: Number(totalSalesOrderValue.toFixed(2)),
      totalOrderValue: Number(totalSalesOrderValue.toFixed(2)),
      totalAmount: Number(totalSalesOrderValue.toFixed(2)),
      totalRevenue: Number(totalSalesOrderValue.toFixed(2)),
      confirmedOrderValue: Number(confirmedOrderValue.toFixed(2)),
      activeOrderValue: Number(confirmedOrderValue.toFixed(2)),
      draftOrderValue: Number(draftOrderValue.toFixed(2)),
      cancelledOrderValue: Number(cancelledOrderValue.toFixed(2)),
      totalSubTotal: Number(totalSubTotal.toFixed(2)),
      totalTaxableValue: Number(totalTaxableValue.toFixed(2)),
      totalTax: Number(totalTax.toFixed(2)),
      totalCgst: Number(totalCgst.toFixed(2)),
      totalSgst: Number(totalSgst.toFixed(2)),
      totalIgst: Number(totalIgst.toFixed(2)),
      totalDiscount: Number(totalDiscount.toFixed(2)),
      totalRoundOff: Number(totalRoundOff.toFixed(2)),
      draftOrders: draftOrderCount,
      draftOrderCount,
      pendingOrders: pendingOrderCount,
      pendingOrderCount,
      confirmedOrders: confirmedOrderCount,
      confirmedOrderCount,
      processingOrders: processingOrderCount,
      processingOrderCount,
      shippedOrders: shippedOrderCount,
      shippedOrderCount,
      deliveredOrders: deliveredOrderCount,
      deliveredOrderCount,
      completedOrders: deliveredOrderCount,
      cancelledOrders: cancelledOrderCount,
      cancelledOrderCount,
      openOrders: openOrderCount,
      openOrderCount,
      activeOrders: openOrderCount
    };

    return {
      summary,
      orders: data,
      data
    };
  }

  static async getSaleOrderItemsReportData(filters: { franchiseId?: string; startDate?: string; endDate?: string; status?: string; search?: string; customerId?: string }): Promise<any> {
    const { start, end } = parseInclusiveDates(filters.startDate, filters.endDate);

    const where: any = {};
    if (filters.status && filters.status !== 'ALL' && filters.status !== '') {
      where.salesOrder = { status: filters.status };
    }
    if (filters.customerId) {
      where.salesOrder = { ...(where.salesOrder || {}), customerId: filters.customerId };
    }
    if (start || end) {
      where.salesOrder = {
        ...(where.salesOrder || {}),
        createdAt: {
          ...(start ? { gte: start } : {}),
          ...(end ? { lte: end } : {})
        }
      };
    }
    if (filters.franchiseId) {
      where.salesOrder = {
        ...(where.salesOrder || {}),
        OR: [
          { customer: { franchiseId: filters.franchiseId } },
          { customerId: null }
        ]
      };
    }
    if (filters.search) {
      where.OR = [
        { productName: { contains: filters.search, mode: 'insensitive' } },
        { salesOrder: { orderNumber: { contains: filters.search, mode: 'insensitive' } } },
        { salesOrder: { customerName: { contains: filters.search, mode: 'insensitive' } } }
      ];
    }

    const items = await prisma.salesOrderItem.findMany({
      where,
      include: {
        salesOrder: {
          include: { customer: true }
        }
      },
      orderBy: { salesOrder: { createdAt: 'desc' } }
    });

    const quantityByUnit: Record<string, number> = {};
    let totalLineItemValue = 0;
    let totalTax = 0;
    let totalDiscount = 0;
    let totalQuantity = 0;

    const data = items.map(item => {
      const isCancelled = item.salesOrder?.status === 'CANCELLED';
      const unit = item.unit ? item.unit.toUpperCase().trim() : 'PCS';
      const qty = item.quantity || 0;

      if (!isCancelled) {
        totalQuantity += qty;
        totalLineItemValue += item.totalAmount || 0;
        totalTax += item.taxAmount || 0;
        totalDiscount += item.discountAmount || 0;
        quantityByUnit[unit] = (quantityByUnit[unit] || 0) + qty;
      }

      const orderDate = item.salesOrder?.orderDate || item.salesOrder?.createdAt || new Date();

      return {
        id: item.id,
        itemId: item.id,
        salesOrderId: item.salesOrderId,
        orderId: item.salesOrderId,
        salesOrderNo: item.salesOrder?.orderNumber || '—',
        orderNumber: item.salesOrder?.orderNumber || '—',
        orderNo: item.salesOrder?.orderNumber || '—',
        date: orderDate.toISOString(),
        orderDate: orderDate.toISOString(),
        customerName: item.salesOrder?.customerName || item.salesOrder?.customer?.name || 'Walk-in Customer',
        customer: item.salesOrder?.customerName || item.salesOrder?.customer?.name || 'Walk-in Customer',
        customerId: item.salesOrder?.customerId,
        itemName: item.productName,
        productName: item.productName,
        productId: item.productId,
        orderedQty: item.quantity,
        quantity: item.quantity,
        qty: item.quantity,
        unit,
        uom: unit,
        rate: item.rate,
        unitPrice: item.rate,
        price: item.rate,
        discountPercent: item.discountPercent,
        discountAmount: item.discountAmount,
        taxPercent: item.taxPercent,
        taxAmount: item.taxAmount,
        totalAmount: item.totalAmount,
        amount: item.totalAmount,
        lineAmount: item.totalAmount,
        status: item.salesOrder?.status || 'DRAFT',
        orderStatus: item.salesOrder?.status || 'DRAFT'
      };
    });

    const distinctUnits = Object.keys(quantityByUnit);
    let formattedQuantity = '';
    if (distinctUnits.length === 1) {
      formattedQuantity = `${totalQuantity} ${distinctUnits[0]}`;
    } else if (distinctUnits.length > 1) {
      formattedQuantity = distinctUnits.map(u => `${quantityByUnit[u]} ${u}`).join(' • ');
    } else {
      formattedQuantity = '0';
    }

    const summary = {
      totalOrderedQuantity: Number(totalQuantity.toFixed(2)),
      totalQuantity: Number(totalQuantity.toFixed(2)),
      formattedQuantity,
      quantityByUnit,
      totalLineItems: items.length,
      numberOfItems: items.length,
      totalLineItemValue: Number(totalLineItemValue.toFixed(2)),
      totalAmount: Number(totalLineItemValue.toFixed(2)),
      totalTax: Number(totalTax.toFixed(2)),
      totalDiscount: Number(totalDiscount.toFixed(2))
    };

    const result: any = data;
    result.summary = summary;
    result.items = data;
    result.data = data;

    return result;
  }

  static async getSaleOrderItemReportData(filters: any) {
    return this.getSaleOrderItemsReportData(filters || {});
  }

  static async getLoanStatementData(filters: any) {
    return this.getLoanStatement(filters || {});
  }

  static async getTDSReceivableData(franchiseId?: any, startDate?: any, endDate?: any) {
    return this.getTdsReceivableData(franchiseId, startDate, endDate);
  }

  static async getTrialBalance(filters: any) {
    return this.getTrialBalanceReport(filters || {});
  }

  static async getSACReportData(a?: any, b?: any, c?: any) {
    return this.getSacReportData(a, b, c);
  }

  static async getGSTReportData(a?: any, b?: any, c?: any) {
    return this.getGstReportData(a, b, c);
  }

  static async getGSTRateReportData(a?: any, b?: any, c?: any) {
    return this.getGstRateReportData(a, b, c);
  }

  static async getForm27EQData(a?: any, b?: any, c?: any) {
    return this.getForm27eqData(a, b, c);
  }

  static async getTCSReceivableData(a?: any, b?: any, c?: any) {
    return this.getTcsReceivableData(a, b, c);
  }

  static async getTDSPayableData(a?: any, b?: any, c?: any) {
    return this.getTdsPayableData(a, b, c);
  }

  static async getFranchiseReportData(franchiseId?: string) {
    const franchises = await prisma.franchise.findMany({
      where: franchiseId ? { id: franchiseId } : undefined,
      include: {
        orders: { where: { status: 'COMPLETED' } },
        expenses: { where: { isCancelled: false } },
        users: { select: { id: true } }
      },
      orderBy: { name: 'asc' }
    });

    return franchises.map(f => {
      const totalSales = f.orders.reduce((s, o) => s + (o.totalAmount || 0), 0);
      const totalExpenses = f.expenses.reduce((s, e) => s + (e.amount || 0), 0);

      return {
        id: f.id,
        name: f.name,
        location: f.location,
        ownerName: f.ownerName,
        contactNum: f.contactNum,
        status: f.status,
        totalSales: Number(totalSales.toFixed(2)),
        totalExpenses: Number(totalExpenses.toFixed(2)),
        creditLimit: f.creditLimit || 0,
        outstandingAmount: f.outstandingAmount || 0,
        walletBalance: f.walletBalance || 0,
        ordersCount: f.orders.length,
        usersCount: f.users.length
      };
    });
  }
}

