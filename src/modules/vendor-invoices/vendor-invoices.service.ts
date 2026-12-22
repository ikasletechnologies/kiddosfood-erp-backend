import { Prisma } from '@prisma/client';
import prisma from '../../lib/prisma';
import { canonicalState, getStateFromGstin, splitGstAmount, resolveSellerState } from '../../utils/gst-tax.util';
import { PurchaseType } from '@prisma/client';
import { assertBranchMayBuy, assertSameBooks, FINISHED_GOODS_FROM_HQ, VendorScope } from '../procurement/purchase-scope';
import { purchaseBusinessDate, purchaseDateValue } from '../procurement/purchase-dates';
import { normalizePaymentTerms } from '../procurement/po-payment-terms';
import { HSN_CODE } from '../product/gst-details.service';
import { billOutstanding, lockVendor, postVendorLedger, returnedByBill, syncVendorSettlement } from '../procurement/vendor-settlement';
import { writeAuditLog, AuditActor } from '../../lib/audit-log';
import { AppError } from '../../middleware/error.middleware';
import { FranchiseService } from '../franchise/franchise.service';
import { purchaseLineTax } from '../procurement/purchase-tax';

/** The same amount from the same vendor within this many days may be one purchase entered twice. */
const DUPLICATE_WINDOW_DAYS = 90;

/** The vendor's bill number as typed, or undefined when none was given. */
function billNumberOf(value: unknown): string | undefined {
  const number = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  return number && number.toUpperCase() !== 'AUTO' ? number : undefined;
}

function billDateOf(value: unknown): Date | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const date = new Date(value as any);
  if (isNaN(date.getTime())) throw new AppError('Invalid bill date.', 400);
  if (purchaseBusinessDate(date) > purchaseBusinessDate()) throw new AppError('Bill date cannot be in the future.', 400);
  return date;
}

/** What the Purchase Order form asks, on a bill typed without an order. */
export interface BillOrderDetails {
  purchaseType?: string;
  /** Day the goods were ordered; the bill's own date when it is not given. */
  poDate?: string;
  expectedDeliveryDate?: string;
  paymentTerms?: string;
  warehouseId?: string;
  internalNotes?: string;
  vendorNotes?: string;
  /** Place of supply; our own state when it is not given. */
  stateOfSupply?: string;
  /** Paise added to (or taken off) the bill to make it a whole rupee. */
  roundOff?: number;
}

const dayOf = (value: unknown, label: string): Date | undefined => {
  if (value === undefined || value === null || value === '') return undefined;
  let day: string;
  try { day = purchaseDateValue(value, label); } catch (error: any) { throw new AppError(error.message, 400); }
  return new Date(`${day}T00:00:00.000+05:30`);
};
const textOf = (value: unknown) => (typeof value === 'string' && value.trim()) || null;

/** These details as columns of the order that stands behind the bill. */
function orderColumns(data: BillOrderDetails, billDate?: Date) {
  const purchaseType = data.purchaseType || 'RAW_MATERIAL';
  if (!Object.keys(PurchaseType).includes(purchaseType)) throw new AppError(`Unknown purchase type "${purchaseType}".`, 400);
  const poDate = dayOf(data.poDate, 'PO Date');
  if (poDate && purchaseBusinessDate(poDate) > purchaseBusinessDate()) throw new AppError('PO Date cannot be in the future.', 400);
  return {
    purchaseType: purchaseType as PurchaseType,
    createdAt: poDate || billDate || new Date(),
    expectedDeliveryDate: dayOf(data.expectedDeliveryDate, 'Expected Delivery') ?? null,
    paymentTerms: normalizePaymentTerms(data.paymentTerms),
    warehouseId: textOf(data.warehouseId),
    internalNotes: textOf(data.internalNotes),
    vendorNotes: textOf(data.vendorNotes),
  };
}

function roundOffOf(value: unknown): number {
  if (value === undefined || value === null || value === '') return 0;
  const amount = Number(value);
  if (!Number.isFinite(amount) || Math.abs(amount) > 0.501) throw new AppError('Round off cannot be more than 50 paise.', 400);
  return Number(amount.toFixed(2));
}

/** The typed lines, each HSN code checked. */
function billLines(items: unknown): any[] {
  return (Array.isArray(items) ? items : []).map((line, i) => {
    const hsnCode = String(line?.hsnCode ?? '').trim();
    if (hsnCode && !HSN_CODE.test(hsnCode)) throw new AppError(`Item ${i + 1}: HSN code must be 4, 6 or 8 digits.`, 400);
    return hsnCode ? { ...line, hsnCode } : line;
  });
}

export class VendorInvoiceService {
  /**
   * Single source of truth for a Purchase Bill's commercial figures when
   * it's tied to a real PO — used by both this service's manual create()
   * and GRNService.approve()'s automatic bill generation, which used to
   * disagree: approve() correctly derived tax from the PO, the manual
   * "Generate Bill" UI hardcoded 0% tax and could overwrite approve()'s
   * correct figures with the wrong ones. Server-side and authoritative:
   * never trusts a client-supplied amount/tax when a poId is present.
   *
   * With GRN items supplied, bills only what was actually ACCEPTED, at
   * each line's own PO gst rate (not a single blended rate) — under-receipt
   * must not be billed at the full ordered quantity.
   */
  static computeCommercialsFromPO(
    po: { poItems: { inventoryItemId: string | null; gstRate: number; quantity: number; price: number }[]; subtotal: number; cgst: number; sgst: number; igst: number; totalAmount: number; discountAmount?: number | null; freightCost?: number | null; warehouseId?: string | null },
    grnItems?: { materialId: string | null; acceptedQty: number; price: number; warehouseId?: string | null }[],
    buyerState?: string | null,
    sellerState?: string | null
  ) {
    if (!grnItems || grnItems.length === 0) {
      // No GRN context (direct/full-PO bill) — bill the PO's own totals as-is.
      return {
        subtotal: po.subtotal,
        cgst: po.cgst,
        sgst: po.sgst,
        igst: po.igst,
        taxAmount: po.cgst + po.sgst + po.igst,
        discountAmount: po.discountAmount || 0,
        freightCost: po.freightCost || 0,
        amount: po.totalAmount,
        warehouseId: po.warehouseId || null,
      };
    }

    const { Decimal } = Prisma;
    let acceptedSubtotal = new Decimal(0);
    let acceptedValueAtPoPrice = new Decimal(0);
    let cgst = new Decimal(0);
    let sgst = new Decimal(0);
    let igst = new Decimal(0);
    let warehouseId: string | null = null;

    // 1. Calculate accepted value and item-level taxes
    for (const gi of grnItems) {
      if (!gi.acceptedQty || gi.acceptedQty <= 0) continue;
      const poItem = po.poItems.find(p => p.inventoryItemId === gi.materialId);
      const gstRate = new Decimal(purchaseLineTax(po.poItems, gi.materialId, 'Purchase Bill line'));

      const lineSubtotal = new Decimal(gi.acceptedQty).times(gi.price);
      const lineTax = lineSubtotal.times(gstRate).dividedBy(100);
      const lineSplit = splitGstAmount(lineTax.toNumber(), buyerState, sellerState);

      acceptedSubtotal = acceptedSubtotal.plus(lineSubtotal);
      cgst = cgst.plus(lineSplit.cgst);
      sgst = sgst.plus(lineSplit.sgst);
      igst = igst.plus(lineSplit.igst);

      // Fulfillment ratio (below) must reflect how much of the ORDER was
      // received, not how much the price happened to change at receipt —
      // pricing it at the PO's own agreed price (not gi.price, which may be
      // an operator override) keeps a price change from itself inflating or
      // deflating the pro-rated discount/freight.
      const poPrice = poItem ? new Decimal(poItem.price) : new Decimal(gi.price);
      acceptedValueAtPoPrice = acceptedValueAtPoPrice.plus(new Decimal(gi.acceptedQty).times(poPrice));

      if (!warehouseId && gi.warehouseId) warehouseId = gi.warehouseId;
    }

    // 2. Pro-rata PO Discount and Freight based on quantity fulfillment
    const poSubtotal = new Decimal(po.subtotal || 1); // Avoid div by 0
    const fulfillmentRatio = acceptedValueAtPoPrice.dividedBy(poSubtotal);

    const poDiscount = new Decimal(po.discountAmount || 0);
    const poFreight = new Decimal(po.freightCost || 0);

    const proRataDiscount = poDiscount.times(fulfillmentRatio);
    const proRataFreight = poFreight.times(fulfillmentRatio);

    const taxAmount = cgst.plus(sgst).plus(igst);
    
    // Amount = Subtotal + Tax - Discount + Freight
    const finalAmount = acceptedSubtotal.plus(taxAmount).minus(proRataDiscount).plus(proRataFreight);

    // Return plain numbers rounded to 2 decimal places to match DB schema
    return { 
      subtotal: acceptedSubtotal.toDecimalPlaces(2).toNumber(), 
      cgst: cgst.toDecimalPlaces(2).toNumber(), 
      sgst: sgst.toDecimalPlaces(2).toNumber(), 
      igst: igst.toDecimalPlaces(2).toNumber(), 
      taxAmount: taxAmount.toDecimalPlaces(2).toNumber(), 
      discountAmount: proRataDiscount.toDecimalPlaces(2).toNumber(),
      freightCost: proRataFreight.toDecimalPlaces(2).toNumber(),
      amount: finalAmount.toDecimalPlaces(2).toNumber(), 
      warehouseId 
    };
  }

  static async getAll(params: { vendorId?: string; status?: string } = {}, scope: VendorScope = {}) {
    const invoices = await prisma.vendorInvoice.findMany({
      where: {
        vendor: scope,
        ...(params.vendorId ? { vendorId: params.vendorId } : {}),
        ...(params.status ? { status: params.status as any } : {})
      },
      include: {
        vendor: true,
        procurementOrder: { include: { poItems: { include: { inventoryItem: true } } } },
        grn: { include: { items: { include: { inventoryItem: true } } } },
        payments: { where: { status: 'PAID', isCancelled: false }, select: { paidAmount: true } }
      },
      orderBy: { createdAt: 'desc' }
    });

    // Outstanding = gross amount - advance already applied - cash/bank
    // payments already recorded - goods sent back. This is what "Make Payment" should default
    // to, not the invoice's raw gross `amount` (which ignores any advance
    // or partial payment already settled against it).
    const returned = await returnedByBill(prisma, params.vendorId ? { vendorId: params.vendorId, vendor: scope } : { vendor: scope });
    return invoices.map((inv: any) => {
      const paidAmount = (inv.payments || []).reduce((s: number, p: any) => s + (p.paidAmount || 0), 0);
      const returnedAmount = returned.get(inv.id) || 0;
      return { ...inv, paidAmount, returnedAmount, outstanding: billOutstanding(inv, paidAmount, returnedAmount) };
    });
  }

  static async create(data: {
    vendorId: string;
    poId?: string;
    grnId?: string;
    invoiceNumber?: string;
    amount: number;
    subtotal?: number;
    taxAmount?: number;
    cgst?: number;
    sgst?: number;
    igst?: number;
    discountAmount?: number;
    freightCost?: number;
    items?: any[];
    billDate?: string;
    paymentType?: string;
    /** The user has seen the "may be the same purchase" warning and wants this bill anyway. */
    confirmDuplicate?: boolean;
  } & BillOrderDetails, actor?: AuditActor) {
    const invoiceNumber = billNumberOf(data.invoiceNumber);
    const billDate = billDateOf(data.billDate);
    return prisma.$transaction(async (tx) => {
      if (!(await lockVendor(tx, data.vendorId))) throw new AppError('Vendor not found.', 404);
      let actualPoId = data.poId;
      // A bill needs the delivery it is for: billing an order as a whole, on
      // top of the bill its GRN already made, charged the same goods twice.
      if (data.poId && !data.grnId) data = { ...data, grnId: await this.receiptToBill(tx, data.poId) };
      if (data.grnId) {
        const source = await tx.goodsReceipt.findUnique({where:{id:data.grnId},select:{poId:true,status:true}});
        if (!source || source.status !== 'COMPLETED') throw new Error('Purchase Bills require a confirmed GRN.');
        if (actualPoId && actualPoId !== source.poId) throw new Error('The GRN does not belong to this Purchase Order.');
        actualPoId = source.poId;
      }
      let warehouseId: string | null = null;
      let stateOfSupply: string | null = null;
      let roundOff = 0;
      let commercials: { subtotal: number; cgst: number; sgst: number; igst: number; taxAmount: number; discountAmount: number; freightCost: number; amount: number; warehouseId: string | null } | null = null;

      if (!actualPoId) {
        const owner = await tx.vendor.findUnique({ where: { id: data.vendorId }, select: { franchiseId: true } });
        if (!owner) throw new AppError('Vendor not found.', 404);
        if (!(Number(data.amount) > 0)) throw new AppError('Bill amount must be greater than zero.', 400);
        const details = orderColumns(data, billDate);
        const lines = billLines(data.items);
        warehouseId = details.warehouseId;
        roundOff = roundOffOf(data.roundOff);
        const ourState = await resolveSellerState(owner.franchiseId);
        stateOfSupply = data.stateOfSupply ? canonicalState(data.stateOfSupply) : canonicalState(ourState);
        if (data.stateOfSupply && !stateOfSupply) throw new AppError('State of Supply is not a valid state.', 400);
        if (warehouseId) await assertSameBooks(tx, data.vendorId, { warehouseId });
        if (owner.franchiseId && details.purchaseType.startsWith('FINISHED_GOOD')) throw new AppError(FINISHED_GOODS_FROM_HQ, 400);
        // The goods value, when only the total was sent.
        if (data.subtotal == null) {
          const tax = data.taxAmount ?? ((data.cgst || 0) + (data.sgst || 0) + (data.igst || 0));
          data = { ...data, subtotal: Number((data.amount - tax + (data.discountAmount || 0) - (data.freightCost || 0) - roundOff).toFixed(2)) };
        }
        if (!data.confirmDuplicate) await this.assertNotReceivedAlready(tx, data.vendorId, Number(data.amount));
        if (owner.franchiseId) {
          for (const line of data.items || []) {
            const listed = line?.inventoryItemId || line?.materialId;
            const item = typeof listed === 'string' ? await tx.inventoryItem.findUnique({ where: { id: listed } }) : null;
            if (line?.productId || line?.isBulk) await assertBranchMayBuy(tx, { category: 'FINISHED_GOOD' });
            await assertBranchMayBuy(tx, item || { name: line?.itemName || line?.name || line?.description, sku: line?.sku });
          }
        }
        // Auto-generate a Direct Purchase Order — nothing to derive tax from
        // beyond what the caller sent, since there's no PO/GRN backing it.
        const directPo = await tx.procurementOrder.create({
          data: {
            vendorId: data.vendorId,
            franchiseId: owner.franchiseId ?? (await FranchiseService.getHqFranchiseOrNull())?.id ?? null,
            status: 'RECEIVED', // Direct purchase is already received
            totalAmount: data.amount,
            discountAmount: data.discountAmount || 0,
            freightCost: data.freightCost || 0,
            poNumber: `DPO-${Date.now().toString().slice(-6)}`,
            received: true,
            items: lines,
            ...details,
          }
        });
        actualPoId = directPo.id;

        // No PO/GRN to derive tax from — use whatever breakdown the caller
        // supplied, or auto-split a blended taxAmount by vendor-vs-seller
        // state (this used to leave cgst/sgst/igst NULL forever, silently
        // dropping every Direct Purchase bill's GST from GSTR-2).
        if (data.cgst != null || data.sgst != null || data.igst != null) {
          commercials = {
            subtotal: data.subtotal ?? data.amount,
            cgst: data.cgst || 0,
            sgst: data.sgst || 0,
            igst: data.igst || 0,
            taxAmount: data.taxAmount ?? ((data.cgst || 0) + (data.sgst || 0) + (data.igst || 0)),
            discountAmount: data.discountAmount || 0,
            freightCost: data.freightCost || 0,
            amount: data.amount,
            warehouseId,
          };
        } else if (data.taxAmount) {
          const vendor = await tx.vendor.findUnique({ where: { id: data.vendorId }, select: { state: true, gstNumber: true } });
          const split = splitGstAmount(data.taxAmount, getStateFromGstin(vendor?.gstNumber) || vendor?.state, stateOfSupply || ourState);
          commercials = {
            subtotal: data.subtotal ?? data.amount,
            cgst: split.cgst,
            sgst: split.sgst,
            igst: split.igst,
            taxAmount: data.taxAmount,
            discountAmount: data.discountAmount || 0,
            freightCost: data.freightCost || 0,
            amount: data.amount,
            warehouseId,
          };
        }
      } else {
        const po = await tx.procurementOrder.findUnique({ where: { id: actualPoId }, include: { poItems: true, vendor: { select: { state: true } } } });
        if (!po) throw new Error('Purchase Order not found');
        if (po.vendorId !== data.vendorId) throw new Error('The vendor does not match the original Purchase Order.');

        // Bill tied to a real PO — derive subtotal/tax/gross SERVER-SIDE from
        // the PO (and GRN accepted quantities, if this bill came from one)
        // rather than trusting whatever the client computed. This is the fix
        // for GST silently vanishing: the old manual "Generate Bill" screen
        // hardcoded 0% tax client-side and that was taken at face value.
        const grn = data.grnId
          ? await tx.goodsReceipt.findUnique({ where: { id: data.grnId }, include: { items: true } })
          : null;
        const sellerState = await resolveSellerState(po.franchiseId);
        commercials = this.computeCommercialsFromPO(po, grn?.items, po.vendor?.state, sellerState);
      }

      // Discount and freight are the operator's own call on this specific
      // bill (e.g. a negotiated adjustment) — not a fact the server can derive
      // the way GST is, so an explicit value from the caller (the reviewed
      // "New Purchase Bill" form) wins over the PO's pro-rata default computed
      // into `commercials` above. Subtotal/tax stay server-derived regardless
      // (see the comment above `commercials = this.computeCommercialsFromPO`)
      // to avoid reopening the GST-vanishing bug that server-side derivation
      // was built to fix — the final amount is then recomputed from those plus
      // whichever discount/freight actually wins, so the two stay consistent
      // instead of the total silently reflecting a discount that was overridden.
      const finalSubtotal = commercials?.subtotal ?? data.subtotal ?? 0;
      const finalTaxAmount = commercials?.taxAmount ?? data.taxAmount ?? 0;
      const finalDiscountAmount = data.discountAmount ?? commercials?.discountAmount ?? 0;
      const finalFreightCost = data.freightCost ?? commercials?.freightCost ?? 0;
      const finalAmount = Number((finalSubtotal - finalDiscountAmount + finalTaxAmount + finalFreightCost + roundOff).toFixed(2));

      let invoiceId: string;

      if (data.grnId) {
        const existingInvoices = await tx.vendorInvoice.findMany({
          where: { grnId: data.grnId },
          orderBy: { createdAt: 'asc' }
        });

        if (existingInvoices.length > 0) {
          if (existingInvoices.length > 1) throw new Error('Multiple bills already reference this GRN. Review original records before making an audited correction.');
          const targetInvoice = existingInvoices[0];
          if (invoiceNumber) await this.assertNumberFree(tx, data.vendorId, invoiceNumber, targetInvoice.id);
          const recognised = await tx.vendorLedger.count({ where: { invoiceId: targetInvoice.id, referenceType: 'PURCHASE' } });
          if (recognised || targetInvoice.status !== 'PENDING') {
            const changed = Math.abs(targetInvoice.amount-finalAmount)>0.011 || Math.abs((targetInvoice.taxAmount ?? 0)-finalTaxAmount)>0.011;
            if (changed) throw new Error('This Purchase Bill is already posted. Tax or amount changes require an authorised, audited correction.');
            // Posting the GRN made this bill with a number of our own. The
            // vendor's number and date may still be filled in: no money changes.
            return this.saveVendorDetails(tx, targetInvoice, { invoiceNumber, billDate, paymentType: data.paymentType }, actor);
          }

          await tx.vendorInvoice.update({
            where: { id: targetInvoice.id },
            data: {
              vendorId: data.vendorId,
              poId: actualPoId || targetInvoice.poId,
              invoiceNumber: invoiceNumber || targetInvoice.invoiceNumber,
              amount: finalAmount,
              subtotal: finalSubtotal,
              taxAmount: finalTaxAmount,
              cgst: commercials?.cgst,
              sgst: commercials?.sgst,
              igst: commercials?.igst,
              discountAmount: finalDiscountAmount,
              freightCost: finalFreightCost,
              warehouseId: commercials?.warehouseId,
              billDate,
              // Preserve the existing value when the caller doesn't send one
              // (rather than resetting to the CASH default), same as every
              // other field above that falls back to targetInvoice's own value.
              paymentType: data.paymentType ?? targetInvoice.paymentType,
            }
          });
          invoiceId = targetInvoice.id;
        }
      }

      if (!invoiceId!) {
        if (invoiceNumber) await this.assertNumberFree(tx, data.vendorId, invoiceNumber);
        const created = await tx.vendorInvoice.create({
          data: {
            vendorId: data.vendorId,
            poId: actualPoId,
            grnId: data.grnId || null,
            invoiceNumber: invoiceNumber || `BILL-${Date.now().toString().slice(-6)}`,
            amount: finalAmount,
            subtotal: finalSubtotal,
            taxAmount: finalTaxAmount,
            cgst: commercials?.cgst,
            sgst: commercials?.sgst,
            igst: commercials?.igst,
            discountAmount: finalDiscountAmount,
            freightCost: finalFreightCost,
            warehouseId: commercials ? commercials.warehouseId : warehouseId,
            status: 'PENDING',
            billDate: billDate || new Date(),
            paymentType: data.paymentType || 'CASH',
            stateOfSupply,
            roundOff,
          }
        });
        invoiceId = created.id;
        await writeAuditLog(tx, {
          module: 'PURCHASE_BILL', action: 'CREATED', recordId: created.id,
          newValue: { invoiceNumber: created.invoiceNumber, vendorId: created.vendorId, poId: actualPoId, grnId: data.grnId || null, amount: finalAmount, duplicateConfirmed: Boolean(data.confirmDuplicate) },
          actor
        });
      }

      // Recognize the liability the moment the bill exists — see
      // recognizeLiability's comment for why this can't wait behind a
      // manual "approve" step the UI never exposes.
      return this.recognizeLiability(tx, invoiceId);
    }, { maxWait: 10000, timeout: 30000 });
  }

  /** The posted GRN a bill on this order is for. Refuses when there is none, or more than one to choose from. */
  private static async receiptToBill(tx: any, poId: string): Promise<string> {
    const receipts = await tx.goodsReceipt.findMany({
      where: { poId, status: 'COMPLETED' }, select: { id: true, grnNumber: true, invoices: { select: { invoiceNumber: true } } }, orderBy: { createdAt: 'asc' },
    });
    if (!receipts.length) throw new AppError('No goods have been received on this Purchase Order. Post a GRN first: the GRN makes the bill.', 409);
    const open = receipts.filter((r: any) => !r.invoices.length);
    if (open.length === 1) return open[0].id;
    if (!open.length && receipts.length === 1) return receipts[0].id; // its own bill: number and date can be filled in
    const list = (open.length ? open : receipts).map((r: any) => `${r.grnNumber || r.id.slice(0, 8)}${r.invoices[0] ? ` (${r.invoices[0].invoiceNumber})` : ''}`).join(', ');
    throw new AppError(open.length
      ? `This Purchase Order has ${open.length} receipts without a bill: ${list}. Choose the GRN this bill is for.`
      : `Every receipt on this Purchase Order already has a bill: ${list}. Choose the GRN to enter the vendor's bill number on it.`, 409);
  }

  /** "INV-1" and " inv-1" are one number. */
  private static async assertNumberFree(tx: any, vendorId: string, number: string, exceptId = '') {
    const same: any[] = await tx.$queryRaw`SELECT "invoiceNumber" FROM "VendorInvoice" WHERE "vendorId" = ${vendorId} AND id <> ${exceptId} AND lower(btrim("invoiceNumber")) = lower(${number}) LIMIT 1`;
    if (same.length) throw new AppError(`Bill number ${same[0].invoiceNumber} is already entered for this vendor.`, 409);
  }

  /** A bill typed by hand for goods that came in on a GRN would charge them twice. */
  private static async assertNotReceivedAlready(tx: any, vendorId: string, amount: number) {
    const since = new Date(Date.now() - DUPLICATE_WINDOW_DAYS * 24 * 60 * 60 * 1000);
    const same = await tx.vendorInvoice.findFirst({
      where: { vendorId, grnId: { not: null }, createdAt: { gte: since }, amount: { gte: amount - 1, lte: amount + 1 } }, // a rounded total is the same purchase
      select: { invoiceNumber: true, grn: { select: { grnNumber: true } } }, orderBy: { createdAt: 'desc' },
    });
    if (!same) return;
    throw Object.assign(new AppError(`This vendor already has bill ${same.invoiceNumber} for the same amount, made from ${same.grn?.grnNumber || 'a GRN'}. It may be the same purchase.`, 409), { code: 'POSSIBLE_DUPLICATE_BILL' });
  }

  /** Number, date and terms of a bill already in the ledger. Its amounts never change here. */
  private static async saveVendorDetails(tx: any, bill: any, next: { invoiceNumber?: string; billDate?: Date; paymentType?: string }, actor?: AuditActor) {
    const data: any = {};
    if (next.invoiceNumber && next.invoiceNumber !== bill.invoiceNumber) data.invoiceNumber = next.invoiceNumber;
    if (next.billDate && next.billDate.getTime() !== bill.billDate?.getTime()) data.billDate = next.billDate;
    if (next.paymentType && next.paymentType !== bill.paymentType) data.paymentType = next.paymentType;
    const include = { vendor: true, procurementOrder: true, grn: true };
    if (!Object.keys(data).length) return tx.vendorInvoice.findUnique({ where: { id: bill.id }, include });
    const saved = await tx.vendorInvoice.update({ where: { id: bill.id }, data, include });
    if (data.invoiceNumber) {
      await tx.vendorLedger.updateMany({ where: { invoiceId: bill.id, referenceType: 'PURCHASE' }, data: { referenceId: data.invoiceNumber, note: `Purchase Bill #${data.invoiceNumber} — Liability Recognized` } });
      if (bill.grnId) await tx.inventoryBatch.updateMany({ where: { billNumber: bill.invoiceNumber, goodsReceiptItem: { grnId: bill.grnId } }, data: { billNumber: data.invoiceNumber } });
    }
    await writeAuditLog(tx, {
      module: 'PURCHASE_BILL', action: 'VENDOR_DETAILS_UPDATED', recordId: bill.id,
      oldValue: { invoiceNumber: bill.invoiceNumber, billDate: bill.billDate, paymentType: bill.paymentType }, newValue: data, actor
    });
    return saved;
  }

  /**
   * Three-way match: the bill against what its GRN accepted at the order's
   * prices and tax, with the order's discount and freight in proportion. A
   * price changed at receipt is a mismatch, because the order says otherwise.
   * A paid bill keeps its status; the result is in `matchResult`.
   */
  static async match(invoiceId: string, actor?: AuditActor) {
    return prisma.$transaction(async (tx) => {
      const invoice = await tx.vendorInvoice.findUnique({
        where: { id: invoiceId },
        include: { vendor: true, procurementOrder: { include: { poItems: true } }, grn: { include: { items: true } } }
      });
      if (!invoice) throw new AppError('Bill not found', 404);
      if (!invoice.grn) throw new AppError('This bill has no GRN to compare it with.', 409);
      const po = invoice.procurementOrder;
      const lineOf = (item: any) => po.poItems.find(p => p.id === item.poItemId) || po.poItems.find(p => p.inventoryItemId === item.materialId);
      const atOrderPrice = invoice.grn.items.map(item => ({ ...item, price: lineOf(item)?.price ?? item.price }));
      const expected = this.computeCommercialsFromPO(po, atOrderPrice, invoice.vendor.state, await resolveSellerState(po.franchiseId));
      const differences: string[] = [];
      for (const item of invoice.grn.items) {
        const line = lineOf(item);
        if (!line) differences.push(`A received item is not on the Purchase Order.`);
        else if (item.acceptedQty > 0 && Math.abs(item.price - line.price) > 0.005) differences.push(`${line.itemName || 'Item'}: received at ₹${item.price}, ordered at ₹${line.price}.`);
      }
      const near = (a: number | null, b: number) => Math.abs((a || 0) - b) <= 1;
      if (!near(invoice.amount, expected.amount)) differences.push(`Bill total ₹${invoice.amount}, expected ₹${expected.amount}.`);
      else if (!near(invoice.taxAmount, expected.taxAmount)) differences.push(`Bill tax ₹${invoice.taxAmount || 0}, expected ₹${expected.taxAmount}.`);
      const matchResult = { status: differences.length ? 'MISMATCH' : 'MATCHED', expectedAmount: expected.amount, differences };
      const { procurementOrder: _order, grn: _grn, ...bill } = invoice;
      if (invoice.status === 'PAID') return { ...bill, matchResult };
      const saved = await tx.vendorInvoice.update({ where: { id: invoiceId }, data: { status: matchResult.status as any }, include: { vendor: true, procurementOrder: true, grn: true } });
      await writeAuditLog(tx, { module: 'PURCHASE_BILL', action: 'MATCHED', recordId: invoiceId, oldValue: { status: invoice.status }, newValue: matchResult, actor });
      return { ...saved, matchResult };
    });
  }

  /**
   * Recognize a bill's liability in the Vendor Ledger (CREDIT) and attribute
   * whatever PO-level advance reservation belongs to it — the single place
   * this happens, called both automatically the moment a bill is created
   * (GRNService.approve()'s auto-generated bill, and this service's own
   * create()) and from the explicit approve() endpoint below.
   *
   * This used to run ONLY inside approve(), which nothing in the product
   * ever calls — the UI's only action on a PENDING bill is "Make Payment".
   * That meant a bill's liability was never posted, "Total Purchases"
   * stayed ₹0 forever, and advanceApplied stayed 0 so Make Payment/outstanding
   * used the full gross amount instead of net-of-advance. Recognizing the
   * liability at creation time (not behind an unreachable manual approval
   * step) is what makes the GRN → Bill → Pay flow correct without adding a
   * click nobody was ever going to make.
   *
   * Idempotent: a VendorLedger PURCHASE row already existing for this
   * invoice means liability was already recognized (e.g. create() called
   * again for the same GRN, or approve() called after auto-recognition
   * already ran) — skip re-posting so the liability, and Total Purchases,
   * never get double-counted.
   */
  static async recognizeLiability(tx: any, invoiceId: string) {
    const invoice = await tx.vendorInvoice.findUnique({
      where: { id: invoiceId },
      include: { vendor: true, procurementOrder: true }
    });
    if (!invoice) throw new Error('Invoice not found');

    const alreadyRecognized = await tx.vendorLedger.findFirst({
      where: { invoiceId: invoice.id, referenceType: 'PURCHASE' }
    });
    if (alreadyRecognized) return invoice;

    await lockVendor(tx, invoice.vendorId);
    await postVendorLedger(tx, {
      vendorId: invoice.vendorId,
      type: 'CREDIT',
      amount: invoice.amount,
      sourceModule: 'FINANCE',
      referenceType: 'PURCHASE',
      referenceId: invoice.invoiceNumber,
      invoiceId: invoice.id,
      note: `Purchase Bill #${invoice.invoiceNumber} — Liability Recognized`
    });

    // The advance is already in the ledger as the DEBIT from the day it was
    // paid; it needs no second row. How much of it this bill uses
    // (`advanceApplied`) and whether the bill is settled is worked out here.
    await syncVendorSettlement(tx, invoice.vendorId);
    return tx.vendorInvoice.findUnique({ where: { id: invoiceId }, include: { vendor: true, procurementOrder: true, grn: true } });
  }

  /**
   * Explicit approve endpoint — kept for the 3-way-match/manual-approval
   * API surface. Delegates to recognizeLiability (idempotent: a no-op if
   * the bill's liability was already recognized at creation time) and then
   * moves the status to APPROVED for any caller that still relies on that
   * transition, unless it's already PAID.
   */
  static async approve(invoiceId: string, actor?: AuditActor) {
    return prisma.$transaction(async (tx) => {
      const invoice = await tx.vendorInvoice.findUnique({ where: { id: invoiceId } });
      if (!invoice) throw new AppError('Bill not found', 404);
      if (invoice.status === 'PAID') throw new Error('Invoice already paid');

      const recognized = await this.recognizeLiability(tx, invoiceId);
      if (recognized.status === 'PAID') return recognized;

      await writeAuditLog(tx, { module: 'PURCHASE_BILL', action: 'APPROVED', recordId: invoiceId, oldValue: { status: invoice.status }, newValue: { invoiceNumber: invoice.invoiceNumber }, actor });
      return tx.vendorInvoice.update({
        where: { id: invoiceId },
        data: { status: 'APPROVED' },
        include: { vendor: true, procurementOrder: true }
      });
    });
  }
}
