import { Prisma } from '@prisma/client';
import prisma from '../../lib/prisma';
import { ProcurementService } from '../procurement/procurement.service';
import { InventoryService } from '../inventory/inventory.service';
import { PurchaseLotsService } from '../inventory/purchase-lots.service';
import { VendorScope } from '../procurement/purchase-scope';
import { purchaseLineTax } from '../procurement/purchase-tax';
import { syncPOReceiptState } from '../procurement/po-fulfilment';
import { AppError } from '../../middleware/error.middleware';
import { writeAuditLog, AuditActor } from '../../lib/audit-log';
import { lockVendor, postPurchaseReturn, syncVendorSettlement } from '../procurement/vendor-settlement';
import { toStockQuantity } from '../procurement/purchase-units';


export interface GrnReturnUpdateInput {
  status: string;
  reason?: string;
  dispatchedAt?: string;
  dispatchReference?: string;
  vendorAcknowledgedAt?: string;
  creditNoteRef?: string;
}

/** Allowed next statuses of a GRN-rejection return (see advanceGrnReturn). */
export const GRN_RETURN_FLOW: Record<string, string[]> = {
  PENDING: ['APPROVED'],
  APPROVED: ['RETURNED_TO_VENDOR'],
  RETURNED_TO_VENDOR: ['VENDOR_ACKNOWLEDGED', 'CREDIT_PENDING', 'REPLACEMENT_PENDING'],
  VENDOR_ACKNOWLEDGED: ['CREDIT_PENDING', 'REPLACEMENT_PENDING'],
  CREDIT_PENDING: ['COMPLETED'],
  REPLACEMENT_PENDING: ['CREDIT_PENDING', 'COMPLETED'],
  COMPLETED: [],
};
export const GRN_RETURN_STEPS = ['PENDING', 'APPROVED', 'RETURNED_TO_VENDOR', 'VENDOR_ACKNOWLEDGED', 'CREDIT_PENDING | REPLACEMENT_PENDING', 'COMPLETED'];

type ReturnItemInput = {
  itemName: string;
  quantity: number;
  unit: string;
  rate: number;
  // Optional: the received lot being sent back (see PurchaseLotsService).
  inventoryBatchId?: string;
  materialId?: string;
  baseQty?: number;
  unitCost?: number;
};


async function generateRFQNumber() {
  const year = new Date().getFullYear();
  const count = await prisma.requestForQuotation.count({
    where: { createdAt: { gte: new Date(year, 0, 1) } }
  });
  return `RFQ-${year}-${(count + 1).toString().padStart(5, '0')}`;
}

/**
 * Transaction-safe purchase return number (PR-YYYY-NNNNN). The previous
 * count-based number collided under concurrency (returnNumber is unique). The
 * sequence row is seeded from the highest existing number on first use so
 * numbering continues where it left off.
 */
async function generateReturnNumber(tx: any): Promise<string> {
  const year = new Date().getFullYear();
  const key = `PURCHASE_RETURN_${year}`;
  const prefix = `PR-${year}-`;
  const existingSeq = await tx.numberSequence.findUnique({ where: { key } });
  if (!existingSeq) {
    const rows = await tx.purchaseReturn.findMany({ where: { returnNumber: { startsWith: prefix } }, select: { returnNumber: true } });
    const max = rows.reduce((m: number, r: any) => {
      const n = parseInt(String(r.returnNumber).slice(prefix.length), 10);
      return Number.isFinite(n) && n > m ? n : m;
    }, 0);
    await tx.numberSequence.upsert({ where: { key }, create: { key, value: max }, update: {} });
  }
  const seq = await tx.numberSequence.update({ where: { key }, data: { value: { increment: 1 } } });
  return `${prefix}${seq.value.toString().padStart(5, '0')}`;
}

export class PurchaseService {
  // ─── RFQ (New Enterprise Structure) ──────────────────────────────────────────

  static async getRFQs(filters: { status?: string; search?: string }) {
    const where: any = {};
    if (filters.status) where.status = filters.status;
    if (filters.search) {
      where.OR = [
        { rfqNumber: { contains: filters.search, mode: 'insensitive' } },
        { notes: { contains: filters.search, mode: 'insensitive' } }
      ];
    }
    return prisma.requestForQuotation.findMany({
      where,
      include: { 
         purchaseRequest: true,
         quotations: { include: { vendor: true, items: true } }
      },
      orderBy: { createdAt: 'desc' }
    });
  }

  static async getRFQById(id: string) {
    return prisma.requestForQuotation.findUnique({
      where: { id },
      include: { 
         purchaseRequest: true,
         quotations: { include: { vendor: true, items: true } }
      }
    });
  }

  static async createRFQ(data: {
    purchaseRequestId?: string;
    deadline?: string;
    notes?: string;
    createdBy?: string;
  }) {
    return prisma.requestForQuotation.create({
      data: {
        rfqNumber: await generateRFQNumber(),
        purchaseRequestId: data.purchaseRequestId,
        deadline: data.deadline ? new Date(data.deadline) : undefined,
        notes: data.notes,
        createdBy: data.createdBy,
        status: 'OPEN'
      }
    });
  }

  static async addVendorQuotation(rfqId: string, data: {
     vendorId: string;
     validUntil?: string;
     notes?: string;
     items: Array<{ itemName: string; quantity: number; unit: string; quotedRate: number; notes?: string }>;
  }) {
     if (!data?.vendorId) throw new AppError('Vendor is required.', 400);
     if (!Array.isArray(data.items) || data.items.length === 0) throw new AppError('At least one quotation item is required.', 400);
     for (const item of data.items) {
       if (!item?.itemName?.trim() || !item?.unit?.trim()) throw new AppError('Every quotation item needs an item name and unit.', 400);
       if (!Number.isFinite(item.quantity) || item.quantity <= 0) throw new AppError('Every quotation item needs a finite quantity greater than zero.', 400);
       if (!Number.isFinite(item.quotedRate) || item.quotedRate < 0) throw new AppError('Every quotation item needs a finite quoted rate of zero or more.', 400);
     }
     const validUntil = data.validUntil ? new Date(data.validUntil) : null;
     if (validUntil && (isNaN(validUntil.getTime()) || validUntil.getTime() < new Date().setHours(0, 0, 0, 0))) {
       throw new AppError('Valid until must be a valid date that is not in the past.', 400);
     }
     const totalAmount = data.items.reduce((s, i) => s + i.quantity * i.quotedRate, 0);
     if (!Number.isFinite(totalAmount)) throw new AppError('Quotation total is too large.', 400);

     return prisma.$transaction(async (tx) => {
       // Locking the RFQ serializes quote submissions, including two requests
       // from the same vendor that arrive together.
       const locked: any[] = await tx.$queryRaw`SELECT id, status FROM "RequestForQuotation" WHERE id = ${rfqId} FOR UPDATE`;
       if (!locked.length) throw new AppError('RFQ not found.', 404);
       if (locked[0].status !== 'OPEN') throw new AppError('Only an OPEN RFQ can accept quotations.', 409);

       const vendor = await tx.vendor.findUnique({ where: { id: data.vendorId } });
       if (!vendor) throw new AppError('Vendor not found.', 404);
       if (vendor.franchiseId !== null) throw new AppError('RFQs can only accept quotations from HQ vendors.', 400);
       if (vendor.status !== 'ACTIVE') throw new AppError('Only an ACTIVE vendor can submit a quotation.', 409);
       const duplicate = await tx.vendorQuotation.findFirst({ where: { rfqId, vendorId: data.vendorId }, select: { id: true } });
       if (duplicate) throw new AppError('This vendor has already quoted on this RFQ.', 409);

       return tx.vendorQuotation.create({
          data: {
             rfqId,
             vendorId: data.vendorId,
             totalAmount,
             validUntil,
             notes: data.notes,
             status: 'PENDING',
             items: {
                create: data.items.map(item => ({
                   itemName: item.itemName.trim(),
                   quantity: item.quantity,
                   unit: item.unit.trim(),
                   quotedRate: item.quotedRate,
                   notes: item.notes
                }))
             }
          },
          include: { vendor: true, items: true }
       });
     });
  }

  static async updateRFQ(id: string, data: {
    status?: string;
    notes?: string;
  }) {
    return prisma.requestForQuotation.update({
      where: { id },
      data: { status: data.status as any, notes: data.notes }
    });
  }

  static async convertQuotationToPO(quotationId: string) {
    const quote = await prisma.vendorQuotation.findUnique({
      where: { id: quotationId },
      include: {
        items: true,
        rfq: { include: { purchaseRequest: { include: { items: { include: { inventoryItem: true } } } } } }
      }
    });
    if (!quote) throw new Error('Quotation not found');

    // VendorQuotationItem only stores a free-text itemName (it isn't linked to a
    // real InventoryItem), but a normal PO requires a real inventoryItemId on every
    // line so GST/costing can be computed. Resolve each quoted item to a real
    // InventoryItem: prefer a name match against the RFQ's linked Purchase Request
    // (if any), then fall back to a direct case-insensitive name match. If a line
    // can't be resolved, fail loudly instead of creating a PO with no real items —
    // that's what silently produced the previous broken (poNumber-less) PO.
    const prItemsByName = new Map(
      (quote.rfq?.purchaseRequest?.items || []).map((pi) => [pi.inventoryItem.name.toLowerCase(), pi.inventoryItem])
    );

    const resolvedItems = await Promise.all(
      quote.items.map(async (item) => {
        const key = item.itemName.trim().toLowerCase();
        let inventoryItem = prItemsByName.get(key);
        if (!inventoryItem) {
          inventoryItem = await prisma.inventoryItem.findFirst({
            where: { franchiseId: null, name: { equals: item.itemName, mode: 'insensitive' } }
          }) || undefined;
        }
        if (!inventoryItem) {
          throw new Error(
            `Cannot convert quotation to PO: "${item.itemName}" is not linked to any Inventory item. Add it to Inventory first, then retry.`
          );
        }
        return {
          inventoryItemId: inventoryItem.id,
          quantity: item.quantity,
          price: item.quotedRate || 0
        };
      })
    );

    // Delegate to the real PO-creation path so GST computation, poNumber
    // generation, and structured poItems all match a normally-created PO.
    const po = await ProcurementService.createPurchaseOrder({
      vendorId: quote.vendorId,
      status: 'PENDING_APPROVAL',
      notes: `Converted from Quotation (RFQ ${quote.rfq?.rfqNumber || quote.rfqId})`,
      items: resolvedItems
    });

    await prisma.vendorQuotation.update({ where: { id: quotationId }, data: { status: 'ACCEPTED' } });
    await prisma.requestForQuotation.update({ where: { id: quote.rfqId }, data: { status: 'CLOSED' } });

    // Reject other quotes for this RFQ
    await prisma.vendorQuotation.updateMany({
       where: { rfqId: quote.rfqId, id: { not: quotationId } },
       data: { status: 'REJECTED' }
    });

    return po;
  }

  // ─── Purchase Returns ────────────────────────────────────────────────────────

  static async getPurchaseReturns(filters: { vendorId?: string; status?: string; search?: string; procurementOrderId?: string; id?: string }, scope: VendorScope = {}) {
    const where: any = { vendor: scope };
    if (filters.id) where.id = filters.id;
    if (filters.vendorId) where.vendorId = filters.vendorId;
    if (filters.status) where.status = filters.status;
    if (filters.procurementOrderId) where.procurementOrderId = filters.procurementOrderId;
    if (filters.search) {
      where.OR = [
        { returnNumber: { contains: filters.search, mode: 'insensitive' } },
        { reason: { contains: filters.search, mode: 'insensitive' } }
      ];
    }
    return prisma.purchaseReturn.findMany({
      where,
      include: { vendor: true, procurementOrder: true, items: true, goodsReceipt: { select: { id: true, grnNumber: true, receivedAt: true } } },
      orderBy: { createdAt: 'desc' }
    });
  }

  /**
   * Backfill a Purchase Return's GST breakdown once it's APPROVED/COMPLETED
   * — the point it becomes an "applicable" debit note (see PurchaseReturn's
   * schema comment). Resolve the original lot/PO and stable material ID,
   * rejecting missing or ambiguous source rates. Sum the original per-line
   * tax; gstRate is only the effective display rate for that saved total.
   * The CGST/SGST vs IGST split uses the shared GST utility.
   */
  static async backfillPurchaseReturnTax(tx: any, returnId: string) {
    const { splitGstAmount, resolveSellerState } = require('../../utils/gst-tax.util');
    const pr = await tx.purchaseReturn.findUnique({
      where: { id: returnId },
      include: {
        items: true,
        vendor: { select: { state: true } },
        procurementOrder: { include: { poItems: true } }
      }
    });
    if (!pr) return;
    // GRN-rejection returns are non-financial (see recognizeReturn): no debit note, no GST.
    if (pr.returnSource === 'GRN_REJECTION') return;

    const sellerState = await resolveSellerState(pr.procurementOrder?.franchiseId || null);
    const poItems = pr.procurementOrder?.poItems || [];
    const { Decimal } = Prisma;
    const taxableValue = Number(pr.refundAmount ?? 0);
    let lineTaxTotal = new Decimal(0);
    let lineValueTotal = new Decimal(0);
    for (const item of pr.items) {
      let sourceItems = poItems;
      let materialId = item.materialId;
      if (item.inventoryBatchId) {
        const lot = await tx.inventoryBatch.findUnique({ where:{id:item.inventoryBatchId}, include:{ procurementOrder:{include:{poItems:true}}, goodsReceiptItem:{include:{grn:{include:{procurementOrder:{include:{poItems:true}}}}}} } });
        if (!lot || lot.vendorId !== pr.vendorId) throw new Error('Purchase return lot does not match its original supplier.');
        materialId = lot.inventoryItemId;
        sourceItems = lot.procurementOrder?.poItems || lot.goodsReceiptItem?.grn?.procurementOrder?.poItems || [];
      }
      if (!materialId && sourceItems.length) {
        const matches = sourceItems.filter((p:any)=>(p.itemName || '').trim().toLowerCase() === item.itemName.trim().toLowerCase());
        const ids = [...new Set(matches.map((p:any)=>p.inventoryItemId).filter(Boolean))];
        if (ids.length !== 1) throw new Error('Purchase return source is ambiguous. Select the original purchase lot or PO line.');
        materialId = ids[0];
      }
      if (!sourceItems.length && materialId) sourceItems = await tx.procurementOrderItem.findMany({ where:{inventoryItemId:materialId,procurementOrder:{vendorId:pr.vendorId,goodsReceipts:{some:{status:'COMPLETED'}}}} });
      const rate = purchaseLineTax(sourceItems,materialId,item.itemName);
      const lineValue = new Decimal(item.totalAmount ?? item.quantity * item.rate);
      lineValueTotal = lineValueTotal.plus(lineValue);
      lineTaxTotal = lineTaxTotal.plus(lineValue.times(rate).div(100));
    }
    const taxAmount = lineValueTotal.gt(0) ? lineTaxTotal.times(taxableValue).div(lineValueTotal).toDecimalPlaces(2).toNumber() : 0;
    const gstRate = taxableValue > 0 ? Number((taxAmount/taxableValue*100).toFixed(4)) : 0;
    const split = splitGstAmount(taxAmount, pr.vendor?.state, sellerState);

    await tx.purchaseReturn.update({
      where: { id: returnId },
      data: { taxableValue, gstRate, cgst: split.cgst, sgst: split.sgst, igst: split.igst, taxAmount }
    });
  }

  /**
   * Posts a completed return to the vendor ledger, on the bill its goods came
   * in on, and settles that bill again. Safe to repeat. A GRN-rejection return
   * moves no money (audit C-04): rejected goods were never billed.
   */
  static async recognizeReturn(tx: any, returnId: string) {
    const { vendorId } = await tx.purchaseReturn.findUniqueOrThrow({ where: { id: returnId }, select: { vendorId: true } });
    await lockVendor(tx, vendorId);
    const pr = await postPurchaseReturn(tx, returnId);
    await syncVendorSettlement(tx, vendorId);
    return pr;
  }

  static async createPurchaseReturn(data: {
    procurementOrderId?: string;
    vendorId: string;
    reason: string;
    returnSource?: string;
    status?: string;
    items: Array<ReturnItemInput>;
  }, actor?: AuditActor) {
    const { Decimal } = Prisma;
    // Audit C-04: the API creates MANUAL returns only. GRN-rejection returns
    // are generated server-side inside GRNService.approve from the GRN's own
    // rejected quantities (createGrnRejectionReturn) — a client-supplied
    // GRN_REJECTION used to bypass every quantity/rate check.
    const returnSource = data.returnSource ?? 'MANUAL';
    if (returnSource !== 'MANUAL') {
      throw new AppError('GRN rejection returns are created automatically when the GRN is approved; they cannot be submitted directly.', 400);
    }
    // Status is never client-controlled on create; completion (stock out +
    // vendor debit) goes through updatePurchaseReturn.
    if (data.status !== undefined && data.status !== 'PENDING') {
      throw new AppError('A purchase return is always created as PENDING. Complete it with PATCH /api/purchase/returns/:id.', 400);
    }
    const initialStatus = 'PENDING';
    if (!Array.isArray(data.items) || data.items.length === 0) {
      throw new AppError('At least one return item is required.', 400);
    }
    for (const item of data.items) {
      const q = Number(item?.quantity);
      if (!Number.isFinite(q) || q <= 0) throw new AppError('Every return item needs a quantity greater than zero.', 400);
    }

    return prisma.$transaction(async (tx) => {
    // Two returns for one vendor are checked one after the other, so both
    // cannot claim the same goods. The checks below read saved data, which the
    // first return has finished writing when the second gets this lock.
    if (!(await lockVendor(tx, data.vendorId))) throw new AppError('Vendor not found.', 404);
    if (data.procurementOrderId) {
      const po = await prisma.procurementOrder.findUnique({ where: { id: data.procurementOrderId }, select: { vendorId: true } });
      if (!po || po.vendorId !== data.vendorId) throw new AppError('The purchase order does not belong to this vendor.', 400);
    }

    // Lot fields are only ever set below, after server-side validation.
    let resolvedItems: ReturnItemInput[] = data.items.map(({ itemName, quantity, unit, rate }) => ({ itemName, quantity, unit, rate }));

    // Lot-linked lines (Phase 1): the lot must be one this vendor supplied
    // for this material, and the return is capped at what that lot still
    // holds minus what other pending returns already claim on it.
    const lotIds = returnSource === 'MANUAL'
      ? Array.from(new Set(data.items.map(i => i.inventoryBatchId).filter((id): id is string => !!id)))
      : [];
    const lots = lotIds.length ? await prisma.inventoryBatch.findMany({ where: { id: { in: lotIds } } }) : [];
    const lotById = new Map(lots.map(l => [l.id, l]));
    const pendingByLot = await PurchaseLotsService.getPendingReturnClaims(prisma, { batchIds: lotIds });
    const lotRemaining = new Map(lots.map(l => [l.id, l.currentQty - (pendingByLot.get(l.id) || 0)]));

    // MANUAL returns must represent material actually received from this
    // vendor — never trust a client-supplied rate/quantity. Resolve both
    // authoritatively from ProcurementService.getVendorReturnableMaterials
    // (completed-GRN accepted qty and actual weighted price, minus whatever
    // is already claimed by an earlier non-rejected/non-cancelled return) —
    // the SAME source the frontend's material picker calls, so client and
    // server can't drift apart. GRN_REJECTION returns are exempt: they're
    // generated by the GRN page itself from data that was just accepted at
    // that exact moment, and rejected stock was never part of the accepted
    // pool this check validates against.
    if (returnSource === 'MANUAL') {
      const eligible = await ProcurementService.getVendorReturnableMaterials(data.vendorId);
      const eligibleByName = new Map(eligible.map((m: any) => [(m.name || '').toLowerCase().trim(), m]));
      // Tracks remaining balance across ALL items in this one submission —
      // two rows returning the same material must not each pass an
      // independent check against the same total availableQty.
      const remainingByName = new Map(eligible.map((m: any) => [(m.name || '').toLowerCase().trim(), m.availableQty]));

      resolvedItems = data.items.map((item) => {
        const key = (item.itemName || '').toLowerCase().trim();
        const match = eligibleByName.get(key);
        if (!match) {
          throw new Error(`"${item.itemName}" is not an eligible returnable material for this vendor (no completed GRN receipt found, or nothing left available to return).`);
        }
        const remaining = remainingByName.get(key) ?? 0;
        if (item.quantity > remaining + 0.0001) {
          throw new Error(`Cannot return ${item.quantity} ${match.unit} of "${item.itemName}" — only ${remaining} ${match.unit} is available for return.`);
        }
        remainingByName.set(key, remaining - item.quantity);
        if (item.inventoryBatchId) {
          const lot = lotById.get(item.inventoryBatchId);
          if (!lot || lot.vendorId !== data.vendorId || lot.inventoryItemId !== match.materialId) {
            throw new Error(`The selected lot is not a lot of "${item.itemName}" received from this vendor.`);
          }
          if (data.procurementOrderId && lot.procurementOrderId && lot.procurementOrderId !== data.procurementOrderId) throw new Error('The selected return lot belongs to a different Purchase Order.');
          const lotLabel = lot.lotNumber || lot.batchNumber;
          if (lot.status === 'REJECTED' || lot.status === 'RETURNED') {
            throw new Error(`Lot ${lotLabel} is ${lot.status} and cannot be returned.`);
          }
          const left = lotRemaining.get(lot.id) ?? 0;
          if (item.quantity > left + 0.0001) {
            throw new Error(`Cannot return ${item.quantity} ${match.unit} of "${item.itemName}" from lot ${lotLabel} — only ${Number(Math.max(0, left).toFixed(4))} ${match.unit} is left in that lot.`);
          }
          lotRemaining.set(lot.id, left - item.quantity);
          // The returnable unit is the material's stock unit, so quantity is
          // already the base quantity. Rate is this lot's own purchase cost.
          const lotCost = lot.unitCost ?? match.rate;
          return { itemName: item.itemName, quantity: item.quantity, unit: match.unit, rate: lotCost, materialId: match.materialId, inventoryBatchId: lot.id, baseQty: item.quantity, unitCost: lotCost };
        }
        // Authoritative rate always wins over whatever the client sent.
        return { itemName: item.itemName, quantity: item.quantity, unit: match.unit, rate: match.rate, materialId: match.materialId };
      });
    }

    if (returnSource === 'MANUAL' && data.procurementOrderId) {
      const bill = await prisma.vendorInvoice.findFirst({
        where: { poId: data.procurementOrderId },
        include: { grn: { include: { items: { include: { inventoryItem: { select: { unit: true } } } } } } },
        orderBy: { createdAt: 'desc' }
      });

      if (bill && bill.grn) {
        const grnItems = bill.grn.items.filter(i => (i.acceptedQty || 0) > 0);
        const totalBilledValue = grnItems.reduce((s, i) => new Decimal(i.acceptedQty).times(i.price).plus(s), new Decimal(0));

        const effectiveRateMap = new Map<string, InstanceType<typeof Decimal>>();
        for (const gi of grnItems) {
          if (!gi.materialId) continue;
          const lineValue = new Decimal(gi.acceptedQty).times(gi.price);
          const ratio = totalBilledValue.isZero() ? new Decimal(1) : lineValue.dividedBy(totalBilledValue);
          const billGoodsValue = new Decimal(bill.subtotal ?? totalBilledValue).minus(bill.discountAmount ?? 0).plus(bill.freightCost ?? 0);
          const allocatedBillAmount = billGoodsValue.times(ratio);
          // Per stock unit, the unit a return is entered in.
          const effectiveRate = allocatedBillAmount.dividedBy(new Decimal(toStockQuantity(gi.acceptedQty, gi.unit, gi.inventoryItem?.unit)));
          effectiveRateMap.set(gi.materialId, effectiveRate);
        }

        // Refines the already-validated resolvedItems above (quantity cap
        // still applies) with this specific bill's own per-line effective
        // rate, which accounts for that bill's discount/freight allocation
        // — more precise than the vendor-wide weighted average when a
        // specific PO/bill is known. Never re-derives from raw data.items,
        // or the quantity validation above would be silently bypassed.
        resolvedItems = resolvedItems.map((item) => {
          if (item.inventoryBatchId) return item; // lot-linked: keeps its own lot cost
          const effectiveRate = item.materialId ? effectiveRateMap.get(item.materialId) : undefined;
          return effectiveRate ? { ...item, rate: effectiveRate.toDecimalPlaces(4).toNumber() } : item;
        });
      }
    }

    const refundAmount = resolvedItems.reduce((s, i) =>
      new Decimal(s).plus(new Decimal(i.quantity).times(i.rate)).toNumber(), 0);

      const created = await tx.purchaseReturn.create({
        data: {
          returnNumber: await generateReturnNumber(tx),
          procurementOrderId: data.procurementOrderId,
          vendorId: data.vendorId,
          reason: data.reason,
          returnSource,
          status: initialStatus,
          refundAmount,
          items: {
            create: resolvedItems.map((item) => ({
              itemName: item.itemName,
              quantity: item.quantity,
              unit: item.unit,
              rate: item.rate,
              totalAmount: new Decimal(item.quantity).times(item.rate).toDecimalPlaces(4).toNumber(),
              materialId: item.materialId ?? null,
              inventoryBatchId: item.inventoryBatchId ?? null,
              baseQty: item.baseQty ?? null,
              unitCost: item.unitCost ?? null
            }))
          }
        },
        include: { vendor: true, items: true, procurementOrder: true }
      });

      await writeAuditLog(tx, {
        module: 'PURCHASE_RETURN',
        action: 'CREATED',
        recordId: created.id,
        newValue: { returnNumber: created.returnNumber, vendorId: created.vendorId, refundAmount, returnSource },
        actor
      });

      return created;
    }, { maxWait: 10000, timeout: 30000 });
  }

  /**
   * Server-side GRN-rejection return (audit C-04). Called by GRNService.approve
   * inside its transaction. Quantity = the GRN line's own rejectedQty, rate =
   * the GRN line price; nothing comes from the client. One return per GRN
   * (PurchaseReturn.goodsReceiptId is unique), so approval retries are no-ops.
   * Created PENDING: the operator confirms the reason and submits it, which
   * closes the PO quantity (no stock or vendor-ledger effect — rejected goods
   * never entered stock and were never billed).
   */
  static async createGrnRejectionReturn(tx: any, grnId: string, reason?: string | null, createdById?: string | null) {
    const existing = await tx.purchaseReturn.findUnique({ where: { goodsReceiptId: grnId }, include: { items: true } });
    if (existing) return existing;

    const grn = await tx.goodsReceipt.findUnique({
      where: { id: grnId },
      include: { items: { include: { inventoryItem: { select: { name: true } } } }, procurementOrder: { include: { poItems: true } } }
    });
    if (!grn) throw new AppError('GRN not found', 404);

    const lines = grn.items.filter((i: any) => i.materialId && (i.rejectedQty || 0) > 0);
    if (!lines.length) return null;

    const { Decimal } = Prisma;
    const items = lines.map((i: any) => {
      const poItem = (i.poItemId && grn.procurementOrder.poItems.find((p: any) => p.id === i.poItemId))
        || grn.procurementOrder.poItems.find((p: any) => p.inventoryItemId === i.materialId);
      const quantity = Number(i.rejectedQty);
      const rate = Number(i.price);
      return {
        // Same name the PO-fulfilment matcher keys on (poItem.itemName first).
        itemName: poItem?.itemName || i.inventoryItem?.name || 'Unknown Material',
        quantity,
        unit: i.unit || poItem?.unit || 'UNIT',
        rate,
        totalAmount: new Decimal(quantity).times(rate).toDecimalPlaces(4).toNumber(),
        materialId: i.materialId,
        // Linked to the exact PO line and GRN line it was rejected on.
        poItemId: poItem?.id || null,
        grnItemId: i.id,
        reason: i.rejectionReason || null,
      };
    });
    const refundAmount = items.reduce((s: number, i: any) => new Decimal(s).plus(i.totalAmount).toNumber(), 0);
    // Header reason: the GRN-level reason, else the line reasons.
    const lineReasons = [...new Set(items.map((i: any) => i.reason).filter(Boolean))];
    const headerReason = (reason || '').trim()
      || (lineReasons.length ? lineReasons.join('; ').slice(0, 500) : '')
      || 'PENDING_RETURN_REASON';

    const created = await tx.purchaseReturn.create({
      data: {
        returnNumber: await generateReturnNumber(tx),
        procurementOrderId: grn.poId,
        vendorId: grn.procurementOrder.vendorId,
        goodsReceiptId: grn.id,
        reason: headerReason,
        returnSource: 'GRN_REJECTION',
        // RETURN_PENDING: created, NOT yet physically returned.
        status: 'PENDING',
        refundAmount,
        createdById: createdById || null,
        items: { create: items }
      },
      include: { items: true }
    });
    await writeAuditLog(tx, {
      module: 'PURCHASE_RETURN',
      action: 'CREATED',
      recordId: created.id,
      newValue: { returnNumber: created.returnNumber, returnSource: 'GRN_REJECTION', goodsReceiptId: grn.id, grnNumber: grn.grnNumber, poId: grn.poId, items: items.map((i: any) => ({ poItemId: i.poItemId, grnItemId: i.grnItemId, quantity: i.quantity, reason: i.reason })) },
      actor: createdById ? { userId: createdById } : undefined
    });
    return created;
  }

  /**
   * Takes a completed return's goods out of stock. Lot-linked lines come out
   * of exactly that lot at its own cost; legacy name-only lines keep the
   * previous FIFO behaviour unchanged.
   */
  private static async postReturnStock(tx: any, pr: { id: string; returnNumber: string; vendor: { name: string; franchiseId: string | null }; items: any[] }) {
    for (const item of pr.items) {
      const note = `Purchase Return ${pr.returnNumber} to ${pr.vendor.name}`;

      if (item.inventoryBatchId && item.materialId) {
        const baseQty = Number(item.baseQty ?? item.quantity);
        const lot = await tx.inventoryBatch.findUnique({ where: { id: item.inventoryBatchId }, select: { warehouseId: true } });
        const fifo = await PurchaseLotsService.depleteLot(tx, item.inventoryBatchId, item.materialId, baseQty);
        await InventoryService.recordMovement(tx, {
          itemId: item.materialId,
          type: 'RETURN_OUT',
          quantity: -item.quantity,
          baseQty: -baseQty,
          transactionUnit: item.unit,
          referenceType: 'PURCHASE_RETURN',
          referenceId: pr.id,
          warehouseId: lot?.warehouseId || undefined,
          precalculatedFifo: fifo,
          note
        });
        continue;
      }

      // The vendor's branch owns the stock; another branch may stock the same name.
      const material = await tx.inventoryItem.findFirst({
        where: item.materialId ? { id: item.materialId } : { franchiseId: pr.vendor.franchiseId, name: { equals: item.itemName, mode: 'insensitive' } }
      });
      if (material) {
        await InventoryService.recordMovement(tx, {
          itemId: material.id,
          type: 'RETURN_OUT',
          quantity: -item.quantity,
          transactionUnit: item.unit,
          referenceType: 'PURCHASE_RETURN',
          referenceId: pr.id,
          note
        });
      }
    }
  }

  static async updatePurchaseReturn(id: string, data: GrnReturnUpdateInput, actor?: AuditActor) {
    const source = await prisma.purchaseReturn.findUnique({ where: { id }, select: { returnSource: true } });
    if (!source) throw new AppError('Purchase Return not found', 404);
    if (source.returnSource === 'GRN_REJECTION') return this.advanceGrnReturn(id, data, actor);
    const { status } = data;
    if (status === 'APPROVED') {
      throw new Error('APPROVED status is no longer supported. Use COMPLETED instead.');
    }
    if (status !== 'COMPLETED' && status !== 'CANCELLED') {
      throw new Error(`Invalid status "${status}". Allowed statuses are COMPLETED or CANCELLED.`);
    }

    return prisma.$transaction(async (tx) => {
      const existing = await tx.purchaseReturn.findUnique({
        where: { id },
        include: { items: true, vendor: true }
      });
      if (!existing) throw new Error('Purchase Return not found');
      await lockVendor(tx, existing.vendorId);
      const submittedReason = data.reason?.trim();
      if (status === 'COMPLETED' && existing.returnSource === 'GRN_REJECTION' && !submittedReason && existing.reason === 'PENDING_RETURN_REASON') {
        throw new Error('Return reason is required before submitting this GRN product return.');
      }

      // Double-completion protection / Idempotency:
      if (existing.status === 'COMPLETED' && status === 'COMPLETED') {
        await this.recognizeReturn(tx, id);
        return existing;
      }
      if (existing.status === 'COMPLETED') throw new Error('Cannot update a completed return');
      if (existing.status === 'CANCELLED') throw new Error('Cannot update a cancelled return');

      await writeAuditLog(tx, {
        module: 'PURCHASE_RETURN',
        action: `STATUS_${status}`,
        recordId: id,
        oldValue: { status: existing.status },
        newValue: { status, returnSource: existing.returnSource, reason: submittedReason || existing.reason },
        actor
      });

      if (status === 'COMPLETED') {
        // Atomic status claim: update status from PENDING to COMPLETED only if it is currently PENDING.
        // In PostgreSQL/Prisma, updateMany returns count of rows affected. If count === 0, another
        // concurrent request already updated status to COMPLETED.
        const claimed = await tx.purchaseReturn.updateMany({
          where: { id, status: 'PENDING' },
          data: { status: 'COMPLETED', ...(submittedReason ? { reason: submittedReason } : {}) }
        });

        if (claimed.count === 0) {
          // Another concurrent transaction claimed and completed this return.
          const reFetched = await tx.purchaseReturn.findUnique({
            where: { id },
            include: { vendor: true, items: true, procurementOrder: true }
          });
          if (reFetched && reFetched.status === 'COMPLETED') {
            await this.recognizeReturn(tx, id);
            return reFetched;
          }
          throw new Error('Cannot update return: status changed concurrently');
        }

        if (existing.returnSource !== 'GRN_REJECTION') {
          await this.postReturnStock(tx, existing);
        }

        // B. Update Vendor Ledger (DEBIT reduces what we owe the vendor) and GST breakdown
        await this.backfillPurchaseReturnTax(tx, id);
        await this.recognizeReturn(tx, id);

        // A GRN rejection closes the PO line balance only after the operator
        // enters the reason and submits the product return. Fulfilment is
        // accepted stock plus completed GRN-return quantity; the shared
        // po-fulfilment sync recomputes PO line receivedQty / pendingQty and
        // the PO status (PARTIALLY_RECEIVED -> RECEIVED) under row locks.
        if (existing.returnSource === 'GRN_REJECTION' && existing.procurementOrderId) {
          await syncPOReceiptState(tx, existing.procurementOrderId);
        }

        return tx.purchaseReturn.findUnique({
          where: { id },
          include: { vendor: true, items: true, procurementOrder: true }
        });
      }

      return tx.purchaseReturn.update({
        where: { id },
        data: { status: status as any },
        include: { vendor: true, items: true, procurementOrder: true }
      });
    });
  }

  /**
   * GRN-rejection return lifecycle. Rejected goods never entered stock and
   * were never billed, so every step is logistics only (no stock, no vendor
   * ledger). Creating the return does NOT mean the goods left: each physical
   * step is recorded explicitly.
   *
   *   PENDING (return pending) -> APPROVED (ready for dispatch)
   *   -> RETURNED_TO_VENDOR (dispatched: date, reference)
   *   -> VENDOR_ACKNOWLEDGED (optional)
   *   -> CREDIT_PENDING | REPLACEMENT_PENDING (vendor's resolution)
   *   -> COMPLETED (credit: credit-note reference recorded;
   *                 replacement: automatically when the replacement GRN posts)
   *
   * Row-locked; each transition is a conditional claim on the current status
   * (a concurrent duplicate gets 409) and is audit-logged.
   */
  private static async advanceGrnReturn(id: string, data: GrnReturnUpdateInput, actor?: AuditActor) {
    const target = String(data.status || '').toUpperCase();
    const allowedTargets = Object.values(GRN_RETURN_FLOW).flat();
    if (target === 'CANCELLED') {
      throw new AppError('A GRN rejection return cannot be cancelled: the rejected goods must be returned to the vendor and resolved by credit or replacement.', 400);
    }
    if (!allowedTargets.includes(target)) {
      throw new AppError(`Invalid status "${data.status}". GRN rejection returns move through: ${GRN_RETURN_STEPS.join(' -> ')}.`, 400);
    }
    const parseDate = (v: unknown, label: string): Date | null => {
      if (v === undefined || v === null || v === '') return null;
      const d = new Date(String(v));
      if (isNaN(d.getTime())) throw new AppError(`Invalid ${label}.`, 400);
      if (d.getTime() > Date.now() + 5 * 60 * 1000) throw new AppError(`${label} cannot be in the future.`, 400);
      return d;
    };
    const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

    return prisma.$transaction(async (tx) => {
      const locked: any[] = await tx.$queryRaw`SELECT id FROM "PurchaseReturn" WHERE id = ${id} FOR UPDATE`;
      if (!locked.length) throw new AppError('Purchase Return not found', 404);
      const existing = await tx.purchaseReturn.findUniqueOrThrow({ where: { id }, include: { items: true } });
      const from = existing.status;
      if (from === target) {
        throw new AppError(`Return ${existing.returnNumber} is already ${target}.`, 409);
      }
      if (!(GRN_RETURN_FLOW[from] || []).includes(target)) {
        throw new AppError(`Cannot move return ${existing.returnNumber} from ${from} to ${target}. Next allowed: ${(GRN_RETURN_FLOW[from] || []).join(', ') || 'none (resolved)'}.`, 409);
      }

      const now = new Date();
      const update: Record<string, unknown> = { status: target };
      const reason = text(data.reason, 500);
      switch (target) {
        case 'APPROVED': {
          if (!reason && (!existing.reason || existing.reason === 'PENDING_RETURN_REASON')) {
            throw new AppError('Return reason is required before approving this GRN product return.', 400);
          }
          if (reason) update.reason = reason;
          update.approvedAt = now;
          break;
        }
        case 'RETURNED_TO_VENDOR': {
          update.dispatchedAt = parseDate(data.dispatchedAt, 'dispatch date') || now;
          update.dispatchReference = text(data.dispatchReference, 120);
          break;
        }
        case 'VENDOR_ACKNOWLEDGED': {
          update.vendorAcknowledgedAt = parseDate(data.vendorAcknowledgedAt, 'acknowledgement date') || now;
          break;
        }
        case 'CREDIT_PENDING':
        case 'REPLACEMENT_PENDING': {
          if (from === 'REPLACEMENT_PENDING' && existing.items.some(i => (i.replacementReceivedQty || 0) > 0)) {
            throw new AppError('Replacement goods were already received against this return; it cannot be switched to credit.', 409);
          }
          update.resolution = target === 'CREDIT_PENDING' ? 'CREDIT' : 'REPLACEMENT';
          if (!existing.vendorAcknowledgedAt) {
            update.vendorAcknowledgedAt = parseDate(data.vendorAcknowledgedAt, 'acknowledgement date') || now;
          }
          break;
        }
        case 'COMPLETED': {
          if (from === 'REPLACEMENT_PENDING') {
            const owed = existing.items.reduce((s, i) => s + Math.max(0, (i.quantity || 0) - (i.replacementReceivedQty || 0)), 0);
            if (owed > 0.0001) {
              throw new AppError(`Replacement of ${Number(owed.toFixed(4))} unit(s) is still pending. It completes automatically when the replacement GRN is posted.`, 409);
            }
          } else {
            update.creditNoteRef = text(data.creditNoteRef, 120);
          }
          update.completedAt = now;
          break;
        }
      }

      const claimed = await tx.purchaseReturn.updateMany({ where: { id, status: from }, data: update as any });
      if (claimed.count !== 1) throw new AppError('Return status changed concurrently — reload and try again.', 409);

      await writeAuditLog(tx, {
        module: 'PURCHASE_RETURN',
        action: `STATUS_${target}`,
        recordId: id,
        oldValue: { status: from },
        newValue: { ...update, returnSource: existing.returnSource, returnNumber: existing.returnNumber },
        actor
      });

      return tx.purchaseReturn.findUnique({
        where: { id },
        include: { vendor: true, items: true, procurementOrder: true, goodsReceipt: { select: { id: true, grnNumber: true } } }
      });
    });
  }

  static async createRequisition(data: {
    vendorId: string;
    items: Array<{ itemName: string; quantity: number; unit: string; estimatedRate?: number }>;
    notes?: string;
  }) {
    const totalAmount = data.items.reduce((s, i) => s + i.quantity * (i.estimatedRate || 0), 0);

    return prisma.procurementOrder.create({
      data: {
        vendorId: data.vendorId,
        totalAmount,
        items: data.items,
        status: 'PENDING_APPROVAL'
      },
      include: { vendor: true }
    });
  }
}
