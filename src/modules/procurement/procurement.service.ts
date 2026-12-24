import prisma from '../../lib/prisma';
import { InventoryService } from '../inventory/inventory.service';
import { isPOReceiptEligible, savedPOStatus, RECEIPT_READY_PO_STATUSES } from './po-receipt-status';
import { syncPOReceiptState } from './po-fulfilment';
import { purchaseGstRate, purchaseLineTax, validateTaxTotals } from './purchase-tax';
import { purchaseBusinessDate, purchaseDateValue, validateDeliveryDate, validatePurchaseDate } from './purchase-dates';
import { PurchaseLotsService } from '../inventory/purchase-lots.service';
import { FinanceService } from '../finance/finance.service';
import { AccountService } from '../finance/account.service';
import { computeGstFromRate, resolveSellerState } from '../../utils/gst-tax.util';
import { AppError } from '../../middleware/error.middleware';
import { writeAuditLog, AuditActor } from '../../lib/audit-log';
import { assertBranchMayBuy, assertNoProductLine, assertSameBooks, branchIdOf, branchMaterial, FINISHED_GOODS_FROM_HQ, VendorScope } from './purchase-scope';
import { assertAdvanceMatchesTerms, normalizeAdvancePayment, normalizePaymentTerms } from './po-payment-terms';
import { assertOrderUnit, toStockQuantity } from './purchase-units';
import { billOutstanding, lockVendor, lockVendorOfPO, postPurchaseReturn, postVendorLedger, readBillOutstanding, returnedByBill, syncVendorSettlement, vendorLedgerBalance } from './vendor-settlement';

/** Statuses in which a PO has had no receipt/billing effect and may be cancelled (audit C-05). */
export const PO_CANCELLABLE_STATUSES: string[] = ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'ORDERED', 'SENT'];

/** Open statuses in which an advance may still be paid against a PO (audit H-04). */
export const PO_ADVANCE_STATUSES: string[] = ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'ORDERED', 'SENT', 'PARTIALLY_RECEIVED'];

/** A completed GRN that brought in a material, and the PO it was received against. */
interface MaterialSupply { poId: string; poNumber: string | null; grnId: string; grnNumber: string | null; date: Date }

export class ProcurementService {
  /**
   * Create a new vendor/supplier
   */
  static async createVendor(data: { 
    name: string; 
    contact: string; 
    email?: string; 
    address?: string; 
    billingAddress?: string;
    state?: string;
    district?: string;
    city?: string;
    pincode?: string;
    shippingAddress?: string;
    gstType?: string;
    openingBalance?: number;
    openingBalanceType?: string;
    asOfDate?: string;
    creditLimit?: number;
    remark?: string;
    gstNumber?: string;
    category?: string;
    paymentTerms?: any;
    status?: any;
    /** Branch that owns the vendor; empty = HQ. */
    franchiseId?: string | null;
  }) {
    const branchId = await branchIdOf(data.franchiseId);
    // 1. Name Validation (Relaxed)
    if (!data.name || !/^[A-Za-z0-9\s&.,\-()]+$/.test(data.name)) {
      throw new Error("Vendor Name is required and must only contain alphanumeric characters, spaces, and the following symbols: & . , - ( )");
    }

    // 2. Contact Validation (Exactly 10 Numbers)
    if (!data.contact || !/^\d{10}$/.test(data.contact)) {
      throw new Error("Contact Number must be a valid 10-digit number.");
    }

    // 3. Email Validation (Relaxed)
    if (data.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) {
      throw new Error("Please enter a valid email address.");
    }

    const resolvedAddress = data.address || (data as any).billingAddress;
    // 4. Address Validation (Mandatory)
    if (!resolvedAddress || resolvedAddress.trim().length === 0) {
      throw new Error("Registered Office Address is required.");
    }

    try {
      return await prisma.$transaction(async (tx) => {
        // Next V-nnnn code. The lock makes two vendors added at once queue up,
        // and vendors without a code are left out (they would sort first).
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('vendor_code'))`;
        const lastVendor = await tx.vendor.findFirst({ where: { vendorCode: { startsWith: 'V-' } }, orderBy: { vendorCode: 'desc' }, select: { vendorCode: true } });
        const vendorCode = `V-${((parseInt(lastVendor?.vendorCode?.slice(2) || '0', 10) || 0) + 1).toString().padStart(4, '0')}`;

        const vendor = await tx.vendor.create({
          data: {
            vendorCode,
            franchiseId: branchId,
            name: data.name,
            contact: data.contact,
            email: data.email || null,
            address: resolvedAddress,
            state: data.state,
            district: data.district,
            city: data.city,
            pincode: data.pincode,
            shippingAddress: data.shippingAddress,
            gstType: data.gstType,
            openingBalance: Number(data.openingBalance) || 0,
            asOfDate: data.asOfDate ? new Date(data.asOfDate) : null,
            creditLimit: data.creditLimit !== undefined && data.creditLimit !== null ? Number(data.creditLimit) : null,
            remark: data.remark,
            gstNumber: data.gstNumber,
            category: data.category as any,
            paymentTerms: data.paymentTerms || 'IMMEDIATE',
            status: data.status || 'ACTIVE'
          }
        });

        // Generate opening balance ledger entry if applicable
        if (data.openingBalance && data.openingBalance !== 0) {
          const amount = Math.abs(data.openingBalance);
          const type = data.openingBalance > 0 ? 'CREDIT' : 'DEBIT';
          const obNumber = await ProcurementService.generateOpeningBalanceNumber(tx);
          await tx.vendorLedger.create({
            data: {
              vendorId: vendor.id,
              type,
              amount,
              balanceAfterTransaction: data.openingBalance,
              referenceType: 'OPENING_BALANCE',
              referenceId: obNumber,
              paymentMode: 'CASH',
              note: 'Vendor Opening Balance',
              createdAt: data.asOfDate ? new Date(data.asOfDate) : vendor.createdAt
            }
          });
        }

        return vendor;
      });
    } catch (err: any) {
      console.error('[ProcurementService] createVendor Error:', err);
      throw new Error(`Database Error: ${err.message}`);
    }
  }

  /**
   * Vendor "Material History" — what was ACTUALLY supplied, built purely
   * from completed GRNs (GoodsReceiptItem.acceptedQty/price), never from
   * ProcurementOrderItem.quantity/price/total or VendorMaterial (both are
   * PO-commitment/quoted-price data, not a supply transaction). A PO with
   * no completed GRN yet contributes nothing — nothing was actually
   * received. Multiple completed GRNs for the same material accumulate
   * (qty and goods value sum; each GRN's own matching PO-line GST rate is
   * applied to that GRN's own goods value before summing, so a rate change
   * between GRNs can't be blended into one wrong blended rate) instead of
   * the last one silently overwriting the others. Shared by getVendors()
   * and getVendorById() so the vendor list and vendor detail page can never
   * disagree on this figure.
   */
  private static aggregateMaterialHistory(orders: any[]): Array<{
    id: string;
    materialId: string;
    material: any;
    quantity: number;
    totalQuantity: number;
    price: number;
    goodsValue: number;
    gstAmount: number;
    totalAmount: number;
    lastUpdated: Date;
    supplies: MaterialSupply[];
  }> {
    const map = new Map<string, {
      material: any;
      quantity: number;
      goodsValue: number;
      gstAmount: number;
      totalAmount: number;
      lastUpdated: Date;
      supplies: MaterialSupply[];
    }>();

    for (const order of orders || []) {
      for (const grn of order.goodsReceipts || []) {
        if (grn.status !== 'COMPLETED') continue;
        for (const item of grn.items || []) {
          if (!item.inventoryItem || !item.acceptedQty) continue;

          const materialId = item.inventoryItem.id;
          const acceptedQty = Number(item.acceptedQty) || 0;
          const price = Number(item.price) || 0;
          // Bought in G, stocked in KG: quantity and average price are per stock unit.
          const stockQty = toStockQuantity(acceptedQty, item.unit, item.inventoryItem.unit);
          const gstRate = purchaseLineTax(order.poItems || [], item.materialId, item.inventoryItem.name);

          const lineGoodsValue = acceptedQty * price;
          const lineGst = (lineGoodsValue * gstRate) / 100;
          const lastUpdated = grn.receivedAt || grn.createdAt || order.createdAt;

          const prev = map.get(materialId);
          // One entry per GRN, however many lines (lots) of the material it has.
          const supplies = prev?.supplies || [];
          if (!supplies.some(s => s.grnId === grn.id)) {
            supplies.push({ poId: order.id, poNumber: order.poNumber, grnId: grn.id, grnNumber: grn.grnNumber, date: lastUpdated });
          }
          map.set(materialId, {
            material: item.inventoryItem,
            quantity: (prev?.quantity || 0) + stockQty,
            goodsValue: (prev?.goodsValue || 0) + lineGoodsValue,
            gstAmount: (prev?.gstAmount || 0) + lineGst,
            totalAmount: (prev?.totalAmount || 0) + lineGoodsValue + lineGst,
            lastUpdated: (!prev || lastUpdated > prev.lastUpdated) ? lastUpdated : prev.lastUpdated,
            supplies
          });
        }
      }
    }

    return Array.from(map.entries()).map(([materialId, data]) => ({
      id: materialId,
      materialId,
      material: data.material,
      quantity: Number(data.quantity.toFixed(4)),
      totalQuantity: Number(data.quantity.toFixed(4)),
      // Weighted-average actual price across all completed GRNs — for a
      // single GRN this is just that GRN's own price.
      price: data.quantity > 0 ? Number((data.goodsValue / data.quantity).toFixed(4)) : 0,
      goodsValue: Number(data.goodsValue.toFixed(2)),
      gstAmount: Number(data.gstAmount.toFixed(2)),
      totalAmount: Number(data.totalAmount.toFixed(2)),
      lastUpdated: data.lastUpdated,
      supplies: data.supplies.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
    }));
  }

  /**
   * Materials a vendor is actually eligible to have returned: reuses
   * aggregateMaterialHistory (the same actual-GRN-price source already
   * powering Vendor Material History) for the received qty/weighted actual
   * rate, then subtracts whatever quantity of that material is already
   * claimed by a non-rejected/non-cancelled PurchaseReturn for this vendor.
   * A PO-only material with no completed GRN never appears here at all —
   * nothing was actually received, so there's nothing to return.
   *
   * Matches a return's `itemName` back to a material by case-insensitive
   * name (not materialId) because PurchaseReturnItem has no material
   * relation — the same matching convention PurchaseService.createPurchaseReturn
   * already uses when resolving a return line to an InventoryItem, not a
   * new rule invented here.
   *
   * This is the single source of truth for both the Manual Purchase Return
   * UI's material picker AND PurchaseService's server-side validation —
   * calling this same method from both places, rather than reimplementing
   * the subtraction in two places that could drift apart.
   */
  static async getVendorReturnableMaterials(vendorId: string) {
    const vendor = await prisma.vendor.findUnique({
      where: { id: vendorId },
      include: {
        orders: {
          include: {
            poItems: { include: { inventoryItem: true } },
            goodsReceipts: { where: { status: 'COMPLETED' }, include: { items: { include: { inventoryItem: true } } } }
          }
        }
      }
    });
    if (!vendor) return [];

    const materials = this.aggregateMaterialHistory(vendor.orders || []);
    if (materials.length === 0) return [];

    // GRN_REJECTION returns are excluded here on purpose: rejected stock was
    // never part of the accepted quantity aggregateMaterialHistory just
    // computed above (acceptedQty already excludes it), so subtracting a
    // rejection return from that same pool would double-count the same
    // units as unavailable. Only MANUAL returns — previously accepted stock
    // physically sent back — actually reduce what's still returnable.
    const existingReturns = await prisma.purchaseReturn.findMany({
      where: { vendorId, status: { notIn: ['REJECTED', 'CANCELLED'] }, returnSource: { not: 'GRN_REJECTION' } },
      include: { items: true }
    });
    const returnedByName = new Map<string, number>();
    for (const pr of existingReturns) {
      for (const item of pr.items) {
        const key = (item.itemName || '').toLowerCase().trim();
        returnedByName.set(key, (returnedByName.get(key) || 0) + item.quantity);
      }
    }

    // Received lots still holding stock, so a return can name the exact lot
    // it sends back (see PurchaseService.createPurchaseReturn).
    const lotsByMaterial = await PurchaseLotsService.getReturnableLotsForVendor(vendorId);

    return materials
      .map(m => {
        const key = (m.material?.name || '').toLowerCase().trim();
        const alreadyReturned = returnedByName.get(key) || 0;
        const availableQty = Number(Math.max(0, m.quantity - alreadyReturned).toFixed(4));
        return {
          materialId: m.materialId,
          name: m.material?.name as string,
          sku: m.material?.sku as string | undefined,
          unit: m.material?.unit as string,
          rate: m.price,
          availableQty,
          lots: lotsByMaterial.get(m.materialId) || []
        };
      })
      .filter(m => m.availableQty > 0);
  }

  static async getVendors(scope: VendorScope = {}) {
    const vendors = await prisma.vendor.findMany({
      where: scope,
      include: {
        franchise: { select: { id: true, name: true } },
        _count: { select: { orders: true } },
        suppliedMaterials: { include: { material: true } },
        ledgerEntries: { select: { type: true, amount: true, referenceType: true } },
        orders: {
          include: {
            poItems: { include: { inventoryItem: true } },
            goodsReceipts: { where: { status: 'COMPLETED' }, include: { items: { include: { inventoryItem: true } } } }
          },
          orderBy: { createdAt: 'desc' }
        }
      },
      orderBy: { name: 'asc' }
    });

    return Promise.all(vendors.map(async (v) => {
      // MASTER ACCOUNTING FORMULA
      let entries = v.ledgerEntries || [];
      
      // AUTO-REPAIR: If openingBalance exists but no ledger entry exists, inject it!
      const hasOpeningBalanceEntry = entries.some(e => e.referenceType === 'OPENING_BALANCE');
      if (!hasOpeningBalanceEntry && v.openingBalance !== 0) {
        const type = v.openingBalance > 0 ? 'CREDIT' : 'DEBIT'; // CREDIT = We owe them
        const amount = Math.abs(v.openingBalance);
        
        const obNumber = await prisma.vendorLedger.count({
          where: { referenceType: 'OPENING_BALANCE' }
        }).then(c => `OB-${String(c + 1).padStart(4, '0')}`);
        
        // Create the missing entry in the database permanently
        const newEntry = await prisma.vendorLedger.create({
          data: {
            vendorId: v.id,
            type,
            amount,
            balanceAfterTransaction: v.openingBalance,
            referenceType: 'OPENING_BALANCE',
            referenceId: obNumber,
            paymentMode: 'CASH',
            note: 'Vendor Opening Balance',
            createdAt: v.asOfDate ? new Date(v.asOfDate) : v.createdAt
          }
        });
        
        // Append it to our local array so the math below is correct immediately
        entries.push(newEntry as any);
      }
      
      const totalPayments = entries
        .filter(e => e.type === 'DEBIT' && e.referenceType === 'PAYMENT')
        .reduce((s, e) => s + (e.amount || 0), 0);

      const totalReturns = entries
        .filter(e => e.type === 'DEBIT' && e.referenceType === 'RETURN')
        .reduce((s, e) => s + (e.amount || 0), 0);

      const totalPurchased = entries
        .filter(e => e.type === 'CREDIT' && e.referenceType === 'PURCHASE')
        .reduce((s, e) => s + (e.amount || 0), 0);
      
      const manualCredits = entries
        .filter(e => e.type === 'CREDIT' && (e.referenceType === 'ADJUSTMENT' || e.referenceType === 'OPENING_BALANCE'))
        .reduce((s, e) => s + (e.amount || 0), 0);
      
      const manualDebits = entries
        .filter(e => e.type === 'DEBIT' && (e.referenceType === 'ADJUSTMENT' || e.referenceType === 'ADVANCE' || e.referenceType === 'OPENING_BALANCE'))
        .reduce((s, e) => s + (e.amount || 0), 0);

      const totalOwedByUs = totalPurchased + manualCredits;
      const totalPaidToThem = totalPayments + totalReturns + manualDebits;

      // Single source of truth for balance/due/advance
      const balance = entries.reduce((acc, e) => acc + (e.type === 'CREDIT' ? e.amount : -e.amount), 0);
      const rawAdvance = balance < 0 ? -balance : 0;
      const reservedAdvance = rawAdvance > 0
        ? (await prisma.procurementOrder.aggregate({
            where: { vendorId: v.id, status: { notIn: ['CLOSED', 'CANCELLED'] } },
            _sum: { advanceApplied: true }
          }))._sum.advanceApplied || 0
        : 0;

      const suppliedMaterials = this.aggregateMaterialHistory(v.orders || []);

      return {
        ...v,
        totalPurchased: totalOwedByUs,
        totalPaid: totalPaidToThem,
        totalPayments,
        balance: balance,
        due: balance > 0 ? balance : 0,
        advance: Math.max(0, rawAdvance - reservedAdvance),
        suppliedMaterials,
        lastOrderDate: v.orders?.[0]?.createdAt || null
      };
    }));
  }

  static async getVendorById(id: string) {
    const vendor = await prisma.vendor.findUnique({
      where: { id },
      include: { 
        franchise: { select: { id: true, name: true } },
        orders: { 
          include: {
            poItems: { include: { inventoryItem: true } },
            goodsReceipts: { where: { status: 'COMPLETED' }, include: { items: { include: { inventoryItem: true } } } },
            invoices: true
          },
          orderBy: { createdAt: 'desc' }
        },
        invoices: { include: { payments: { where: { status: 'PAID', isCancelled: false }, select: { paidAmount: true } } } },
        ledgerEntries: true,
        suppliedMaterials: { include: { material: true } },
        _count: { select: { orders: true } } 
      }
    });

    if (!vendor) return null;

    const entries = vendor.ledgerEntries || [];
    
    // Auto-repair: If openingBalance exists but no ledger entry exists, inject it!
    const hasOpeningBalanceEntry = entries.some(e => e.referenceType === 'OPENING_BALANCE');
    if (!hasOpeningBalanceEntry && vendor.openingBalance !== 0) {
      const type = vendor.openingBalance > 0 ? 'CREDIT' : 'DEBIT';
      const amount = Math.abs(vendor.openingBalance);
      const obNumber = await prisma.vendorLedger.count({
        where: { referenceType: 'OPENING_BALANCE' }
      }).then(c => `OB-${String(c + 1).padStart(4, '0')}`);
      
      const newEntry = await prisma.vendorLedger.create({
        data: {
          vendorId: vendor.id,
          type,
          amount,
          balanceAfterTransaction: vendor.openingBalance,
          referenceType: 'OPENING_BALANCE',
          referenceId: obNumber,
          paymentMode: 'CASH',
          note: 'Vendor Opening Balance',
          createdAt: vendor.asOfDate ? new Date(vendor.asOfDate) : vendor.createdAt
        }
      });
      entries.push(newEntry);
    }

    const totalPayments = entries
      .filter(e => e.type === 'DEBIT' && e.referenceType === 'PAYMENT')
      .reduce((s, e) => s + (e.amount || 0), 0);

    const totalReturns = entries
      .filter(e => e.type === 'DEBIT' && e.referenceType === 'RETURN')
      .reduce((s, e) => s + (e.amount || 0), 0);

    const totalPurchased = entries
      .filter(e => e.type === 'CREDIT' && e.referenceType === 'PURCHASE')
      .reduce((s, e) => s + (e.amount || 0), 0);
    
    const manualCredits = entries
      .filter(e => e.type === 'CREDIT' && (e.referenceType === 'ADJUSTMENT' || e.referenceType === 'OPENING_BALANCE'))
      .reduce((s, e) => s + (e.amount || 0), 0);
    
    const manualDebits = entries
      .filter(e => e.type === 'DEBIT' && (e.referenceType === 'ADJUSTMENT' || e.referenceType === 'ADVANCE' || e.referenceType === 'OPENING_BALANCE'))
      .reduce((s, e) => s + (e.amount || 0), 0);

    const totalOwedByUs = totalPurchased + manualCredits;
    const totalPaidToThem = totalPayments + totalReturns + manualDebits;

    const balance = entries.reduce((acc, e) => acc + (e.type === 'CREDIT' ? e.amount : -e.amount), 0);
    const rawAdvance = balance < 0 ? -balance : 0;
    const reservedAdvance = rawAdvance > 0
      ? (await prisma.procurementOrder.aggregate({
          where: { vendorId: id, status: { notIn: ['CLOSED', 'CANCELLED'] } },
          _sum: { advanceApplied: true }
        }))._sum.advanceApplied || 0
      : 0;

    const suppliedMaterials = this.aggregateMaterialHistory(vendor.orders || []);
    const returned = await returnedByBill(prisma, { vendorId: id });
    const invoices = vendor.invoices.map(({ payments, ...bill }) => {
      const paid = payments.reduce((s, p) => s + (p.paidAmount || 0), 0);
      const returnedAmount = returned.get(bill.id) || 0;
      return { ...bill, paid, paidAmount: paid, returnedAmount, outstanding: billOutstanding(bill, paid, returnedAmount) };
    });

    return {
      ...vendor,
      invoices,
      totalPurchased: totalOwedByUs,
      totalPaid: totalPaidToThem,
      totalPayments,
      totalReturns,
      balance: balance,
      due: balance > 0 ? balance : 0,
      advance: Math.max(0, rawAdvance - reservedAdvance),
      advanceCredit: rawAdvance,
      suppliedMaterials
    };
  }

  static async getVendorFinancials(vendorId: string) {
    const entries = await prisma.vendorLedger.findMany({
      where: { vendorId },
      select: { type: true, amount: true }
    });

    const totalPaid = entries.filter(e => e.type === 'DEBIT').reduce((s, e) => s + e.amount, 0);
    const totalLiability = entries.filter(e => e.type === 'CREDIT').reduce((s, e) => s + e.amount, 0);
    const balance = totalLiability - totalPaid;

    return { totalPaid, totalLiability, balance };
  }

  static async updateVendor(id: string, data: { 
    name?: string; 
    contact?: string; 
    email?: string; 
    address?: string; 
    billingAddress?: string;
    state?: string;
    district?: string;
    city?: string;
    pincode?: string;
    shippingAddress?: string;
    gstType?: string;
    openingBalance?: number;
    openingBalanceType?: string;
    asOfDate?: string | Date | null;
    creditLimit?: number | null;
    remark?: string | null;
    rating?: number | null;
    gstNumber?: string | null;
    category?: string | null;
    paymentTerms?: any;
    status?: any;
    paymentReminderEnabled?: boolean;
    paymentReminderDays?: number;
    vendorCode?: string | null;
  }) {
    if (data.name !== undefined && !/^[A-Za-z0-9\s&.,\-()]+$/.test(data.name)) {
      throw new Error("Vendor Name must only contain alphanumeric characters, spaces, and the following symbols: & . , - ( )");
    }
    if (data.contact !== undefined && !/^\d{10}$/.test(data.contact)) {
      throw new Error("Contact Number must be a valid 10-digit number.");
    }
    if (data.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) {
      throw new Error("Please enter a valid email address.");
    }
    const resolvedAddress = data.address !== undefined ? data.address : (data as any).billingAddress;
    if (resolvedAddress !== undefined && resolvedAddress.trim().length === 0) {
      throw new Error("Registered Office Address cannot be empty.");
    }
    
    const updateData: any = {};
    if (data.name !== undefined) updateData.name = data.name;
    if (data.contact !== undefined) updateData.contact = data.contact;
    if (data.email !== undefined) updateData.email = data.email || null;
    if (resolvedAddress !== undefined) updateData.address = resolvedAddress;
    if (data.state !== undefined) updateData.state = data.state;
    if (data.district !== undefined) updateData.district = data.district;
    if (data.city !== undefined) updateData.city = data.city;
    if (data.pincode !== undefined) updateData.pincode = data.pincode;
    if (data.shippingAddress !== undefined) updateData.shippingAddress = data.shippingAddress;
    if (data.gstType !== undefined) updateData.gstType = data.gstType;
    if (data.openingBalance !== undefined) updateData.openingBalance = Number(data.openingBalance) || 0;
    if (data.asOfDate !== undefined) {
      updateData.asOfDate = data.asOfDate ? new Date(data.asOfDate) : null;
    }
    if (data.creditLimit !== undefined) updateData.creditLimit = data.creditLimit !== null && data.creditLimit !== undefined ? Number(data.creditLimit) : null;
    if (data.remark !== undefined) updateData.remark = data.remark;
    if (data.rating !== undefined) updateData.rating = data.rating !== null && data.rating !== undefined ? Number(data.rating) : null;
    if (data.gstNumber !== undefined) updateData.gstNumber = data.gstNumber;
    if (data.category !== undefined) updateData.category = data.category;
    if (data.paymentTerms !== undefined) updateData.paymentTerms = data.paymentTerms;
    if (data.status !== undefined) updateData.status = data.status;
    if (data.paymentReminderEnabled !== undefined) updateData.paymentReminderEnabled = Boolean(data.paymentReminderEnabled);
    if (data.paymentReminderDays !== undefined) updateData.paymentReminderDays = Number(data.paymentReminderDays);
    if ((data as any).vendorCode !== undefined) updateData.vendorCode = (data as any).vendorCode;
    if ((data as any).manualPurchaseAdj !== undefined) updateData.manualPurchaseAdj = Number((data as any).manualPurchaseAdj);
    if ((data as any).manualAdvanceAdj !== undefined) updateData.manualAdvanceAdj = Number((data as any).manualAdvanceAdj);
    
    return prisma.$transaction(async (tx) => {
      const vendor = await tx.vendor.update({ where: { id }, data: updateData });

      // Synchronize Opening Balance Ledger Entry if it's set or if asOfDate is updated
      if (data.openingBalance !== undefined || data.asOfDate !== undefined) {
        const existingEntry = await tx.vendorLedger.findFirst({
          where: { vendorId: id, referenceType: 'OPENING_BALANCE' }
        });

        const currentBal = data.openingBalance !== undefined ? data.openingBalance : vendor.openingBalance;
        const amount = Math.abs(currentBal);
        const type = currentBal >= 0 ? 'CREDIT' : 'DEBIT';

        const targetDate = data.asOfDate !== undefined 
          ? (data.asOfDate ? new Date(data.asOfDate) : vendor.createdAt)
          : (vendor.asOfDate ? new Date(vendor.asOfDate) : vendor.createdAt);

        if (existingEntry) {
          if (amount === 0) {
            await tx.vendorLedger.delete({ where: { id: existingEntry.id } });
          } else {
            await tx.vendorLedger.update({
              where: { id: existingEntry.id },
              data: { 
                amount, 
                type, 
                balanceAfterTransaction: currentBal,
                note: 'Vendor Opening Balance',
                createdAt: targetDate
              }
            });
          }
        } else if (amount > 0) {
          const obNumber = await ProcurementService.generateOpeningBalanceNumber(tx);
          await tx.vendorLedger.create({
            data: {
              vendorId: id,
              type,
              amount,
              balanceAfterTransaction: currentBal,
              referenceType: 'OPENING_BALANCE',
              referenceId: obNumber,
              paymentMode: 'CASH',
              note: 'Vendor Opening Balance',
              createdAt: targetDate
            }
          });
        }
      }

      if (data.openingBalance !== undefined) {
        await lockVendor(tx, id);
        await syncVendorSettlement(tx, id);
      }
      return vendor;
    });
  }

  static async deleteVendor(id: string) {
    const financials = await this.getVendorFinancials(id);
    if (Math.abs(financials.balance) > 0.01) {
      throw new Error(`Cannot delete vendor with non-zero balance (₹${financials.balance.toLocaleString()})`);
    }

    const pendingOrders = await prisma.procurementOrder.count({
      where: { vendorId: id, status: { in: [...RECEIPT_READY_PO_STATUSES] } }
    });
    if (pendingOrders > 0) {
      throw new Error("Cannot delete vendor with pending Purchase Orders.");
    }

    // ERP Soft Delete: Set status to INACTIVE instead of removing records
    return prisma.vendor.update({
      where: { id },
      data: { status: 'INACTIVE' }
    });
  }

  static async getVendorBalance(vendorId: string, tx: any = prisma): Promise<number> {
    const entries = await tx.vendorLedger.findMany({
      where: { vendorId },
      select: { type: true, amount: true }
    });
    return entries.reduce((acc: number, e: any) => acc + (e.type === 'CREDIT' ? e.amount : -e.amount), 0);
  }

  /**
   * Single source of truth for "how much unspent vendor advance is actually
   * available right now" — used by every place that offers to apply advance
   * (PO creation, the explicit Apply Advance action, invoice approval's
   * auto-utilization, and the Vendor Overview "Advance" figure).
   *
   * getVendorBalance() alone isn't enough: a negative balance means advance
   * was paid, but if some of it has already been earmarked to a specific PO
   * (ProcurementOrder.advanceApplied) that PO's own purchase liability
   * hasn't been billed/recognized yet, so it hasn't yet reduced the raw
   * ledger balance. Subtracting reservations across ALL open POs — including
   * the PO the caller is about to apply advance to — prevents that same
   * advance being offered again, to another PO OR back to this same one.
   *
   * No excludePoId: an earlier version excluded the target PO from the
   * reservation sum, on the assumption a PO calling this always had
   * advanceApplied still at 0. That's false for the common case of a PO
   * that already got advance auto-applied at creation (createPurchaseOrder)
   * — excluding it made that PO's own already-claimed advance look
   * unclaimed again, letting "Apply Advance" grant the same ₹ a second time
   * on top of what the PO already had.
   */
  static async getAvailableAdvance(vendorId: string, tx: any = prisma): Promise<number> {
    const balance = await this.getVendorBalance(vendorId, tx);
    const rawAvailable = balance < 0 ? -balance : 0;
    if (rawAvailable <= 0) return 0;

    const reserved = await tx.procurementOrder.aggregate({
      where: {
        vendorId,
        status: { notIn: ['CLOSED', 'CANCELLED'] }
      },
      _sum: { advanceApplied: true }
    });

    return Math.max(0, rawAvailable - (reserved._sum.advanceApplied || 0));
  }

  static async createPurchaseOrder(data: {
    purchaseDate?: string;
    vendorId: string;
    franchiseId?: string;
    advancePaid?: number;
    accountId?: string; // Source account for advance
    expectedDeliveryDate?: string;
    notes?: string;
    internalNotes?: string;
    vendorNotes?: string;
    deliveryInstructions?: string;
    status?: string;
    warehouseId?: string;
    purchaseType?: string;
    discountAmount?: number;
    freightCost?: number;
    paymentTerms?: string;
    // Fresh money paid to the vendor now (advance). `advancePaid` then only
    // means "vendor credit applied". Without it the legacy behaviour applies
    // (advancePaid consumes credit first, the rest is new money from accountId).
    advancePayment?: { amount: number; accountId: string; paymentMode?: string; reference?: string };
    items: Array<{ inventoryItemId: string; quantity: number; price: number; gstRate?: number; unit?: string; isBulk?: boolean; productId?: string }>;
    manualTax?: { cgst: number, sgst: number, igst: number };
  }, actor?: AuditActor) {
    if (!Array.isArray(data.items) || data.items.length === 0) {
      throw new Error('A Purchase Order must contain at least one item.');
    }
    const seenLineKeys = new Set<string>();
    data.items.forEach((rawItem, index) => {
      const quantity = Number(rawItem.quantity);
      const price = Number(rawItem.price);
      if (!Number.isFinite(quantity) || quantity <= 0) throw new Error('Item ' + (index + 1) + ' quantity must be a number greater than zero.');
      if (!Number.isFinite(price) || price < 0) throw new Error('Item ' + (index + 1) + ' price must be a valid non-negative number.');
      const identity = rawItem.inventoryItemId ? 'inventory:' + rawItem.inventoryItemId : rawItem.productId ? 'product:' + rawItem.productId + ':' + Boolean(rawItem.isBulk) : '';
      if (!identity) throw new Error('Item ' + (index + 1) + ' must reference an inventory item or product.');
      if (seenLineKeys.has(identity)) throw new Error('Duplicate Purchase Order item on line ' + (index + 1) + '. Merge duplicate products into one line.');
      seenLineKeys.add(identity);
    });
    const [vendor, sellerState] = await Promise.all([
      prisma.vendor.findUnique({ where: { id: data.vendorId }, select: { id: true, name: true, state: true, status: true, franchiseId: true } }),
      resolveSellerState(data.franchiseId)
    ]);

    if (!vendor) {
      throw new Error('Vendor not found.');
    }
    if (vendor.status !== 'ACTIVE') {
      throw new Error('This vendor is blocked and cannot be used for Purchase Orders.');
    }
    const branchId = vendor.franchiseId;
    await assertSameBooks(prisma, vendor.id, { franchiseId: data.franchiseId || branchId, warehouseId: data.warehouseId });

    const now = new Date();
    validatePurchaseDate(data.purchaseDate, purchaseBusinessDate(now));
    const deliveryDate = validateDeliveryDate(data.expectedDeliveryDate, purchaseBusinessDate(now), now);
    const purchaseType = (data.purchaseType as string) || 'RAW_MATERIAL';
    const isFinishedGoodsPO = purchaseType === 'FINISHED_GOOD' || purchaseType === 'FINISHED_GOODS';
    const isRawMaterialPO = purchaseType === 'RAW_MATERIAL';
    if (branchId && isFinishedGoodsPO) throw new AppError(FINISHED_GOODS_FROM_HQ, 400);

    const poItemsData = await Promise.all(data.items.map(async (rawItem, itemIndex) => {
      let item = { ...rawItem };
      let inventoryItem = item.inventoryItemId
        ? await prisma.inventoryItem.findUnique({ where: { id: item.inventoryItemId } })
        : null;

      if (branchId) await assertNoProductLine(prisma, item);

      // If item was selected by Product ID (e.g. bulk catalog product or uncatalogued FG variant)
      if (!inventoryItem && item.productId) {
        const prod = await prisma.product.findUnique({ where: { id: item.productId } });
        if (prod) {
          if (item.isBulk) {
            const baseCode = prod.sku || prod.name;
            const bulkSku = baseCode.toUpperCase().endsWith('-BULK') ? baseCode.toUpperCase() : `${baseCode.toUpperCase()}-BULK`;
            const bulkName = prod.name.endsWith(' - Bulk') ? prod.name : `${prod.name} - Bulk`;
            inventoryItem = await prisma.inventoryItem.findFirst({
              where: { franchiseId: null, OR: [{ sku: bulkSku }, { name: bulkName }] }
            });
            if (!inventoryItem) {
              inventoryItem = await prisma.inventoryItem.create({
                data: {
                  name: bulkName,
                  sku: bulkSku,
                  category: 'SEMI_FINISHED',
                  currentStock: 0,
                  unit: item.unit || 'KG',
                  minimumStock: 5,
                }
              });
            }
          } else {
            inventoryItem = await prisma.inventoryItem.findFirst({
              where: { franchiseId: null, OR: [{ sku: prod.sku || undefined }, { name: prod.name }] }
            });
            if (!inventoryItem) {
              inventoryItem = await prisma.inventoryItem.create({
                data: {
                  name: prod.name,
                  sku: prod.sku || `FG-${prod.name.substring(0, 4).toUpperCase()}`,
                  category: 'FINISHED_GOOD',
                  currentStock: 0,
                  unit: item.unit || 'PC',
                  minimumStock: 10,
                }
              });
            }
          }
          item.inventoryItemId = inventoryItem.id;
        }
      }

      // A browser draft may retain IDs for inventory deleted since it was saved.
      // Reject before numbering, creating the PO, or applying any advance.
      if (!inventoryItem) {
        throw new Error(`Item ${itemIndex + 1} is no longer available in inventory. Remove it and select the material again before saving the purchase order.`);
      }
      inventoryItem = await ProcurementService.ownStockItem(prisma, branchId, inventoryItem);

      // Check category compatibility with PO purchaseType:
      if (isRawMaterialPO && inventoryItem?.category === 'FINISHED_GOOD') {
        throw new Error(`"${inventoryItem.name}" is a Finished Good and cannot be purchased on a Raw Material PO — select Finished Goods purchase type.`);
      }
      if (isFinishedGoodsPO && inventoryItem?.category === 'RAW_MATERIAL') {
        throw new Error(`"${inventoryItem.name}" is a Raw Material and cannot be purchased on a Finished Goods PO — select Raw Material purchase type.`);
      }

      assertOrderUnit(inventoryItem!, item.unit, item.quantity);

      const gstRate = purchaseGstRate(item.gstRate, inventoryItem?.name || 'PO line');
      const subtotal = item.quantity * item.price;
      const split = computeGstFromRate(subtotal, gstRate, vendor?.state, sellerState);

      return {
        ...item,
        isBulk: Boolean(item.isBulk),
        productId: item.productId || null,
        inventoryItemId: inventoryItem?.id || item.inventoryItemId,
        itemName: inventoryItem?.name || "Unknown Material",
        gstRate,
        quantity: item.quantity,
        price: item.price,
        unit: item.unit || inventoryItem?.unit || 'UNIT',
        subtotal,
        cgst: split.cgst,
        sgst: split.sgst,
        igst: split.igst,
        total: subtotal + split.taxAmount
      };
    }));

    ProcurementService.assertDistinctLines(poItemsData);

    const totalSubtotal = poItemsData.reduce((acc, item) => acc + item.subtotal, 0);
    const totalCGST = poItemsData.reduce((acc, item) => acc + item.cgst, 0);
    const totalSGST = poItemsData.reduce((acc, item) => acc + item.sgst, 0);
    const totalIGST = poItemsData.reduce((acc, item) => acc + item.igst, 0);
    validateTaxTotals(data.manualTax, {cgst:totalCGST,sgst:totalSGST,igst:totalIGST});

    const discountAmount = data.discountAmount !== undefined && data.discountAmount !== null ? Number(data.discountAmount) : 0;
    if (isNaN(discountAmount) || !isFinite(discountAmount) || discountAmount < 0) {
      throw new Error('Discount must be a valid non-negative number.');
    }
    if (discountAmount > totalSubtotal) {
      throw new Error('Discount cannot exceed subtotal.');
    }

    const freightCost = data.freightCost !== undefined && data.freightCost !== null ? Number(data.freightCost) : 0;
    if (isNaN(freightCost) || !isFinite(freightCost) || freightCost < 0) {
      throw new Error('Freight cost must be a valid non-negative number.');
    }
    const totalAmount = Number(Math.max(0, totalSubtotal + totalCGST + totalSGST + totalIGST - discountAmount + freightCost).toFixed(2));

    // Existing usable credit — see getAvailableAdvance for why this isn't
    // just the raw ledger balance (it also excludes advance already
    // reserved to other open POs, so the same credit can't be handed out
    // twice).
    const existingCredit = await this.getAvailableAdvance(data.vendorId);
    const paymentTerms = normalizePaymentTerms(data.paymentTerms);
    const advancePayment = normalizeAdvancePayment(data.advancePayment);
    let providedAmount: number;
    let newMoneyPayment: number;
    let appliedFromCredit: number;
    if (advancePayment) {
      // Explicit split: credit applied (advancePaid) + fresh money paid now.
      const creditRequested = Math.max(0, Number(data.advancePaid) || 0);
      if (creditRequested > existingCredit + 0.01) {
        throw new AppError(`Only ₹${existingCredit.toFixed(2)} vendor credit is available to apply.`, 400);
      }
      appliedFromCredit = Math.min(creditRequested, existingCredit);
      newMoneyPayment = advancePayment.amount;
      providedAmount = Number((appliedFromCredit + newMoneyPayment).toFixed(2));
    } else {
      providedAmount = data.advancePaid || 0;
      newMoneyPayment = Math.max(0, providedAmount - existingCredit);
      // The rest of providedAmount (up to what existing credit covers) isn't
      // new money — it's previously-received advance being spent on this PO.
      appliedFromCredit = Math.min(providedAmount, existingCredit);
    }
    // Advance must fit the PO total and the selected terms (Partial:
    // 0 < advance < total; 100%: advance = total). Drafts are not checked.
    assertAdvanceMatchesTerms({
      terms: paymentTerms,
      isDraft: savedPOStatus(data.status) === 'DRAFT',
      advance: providedAmount,
      total: totalAmount,
    });

    try {
      return await prisma.$transaction(async (tx) => {
      await lockVendor(tx, data.vendorId);
      // Two orders saved together must not both spend the same vendor credit.
      if (appliedFromCredit > 0 && appliedFromCredit > (await this.getAvailableAdvance(data.vendorId, tx)) + 0.01) {
        throw new AppError('The vendor credit was just used by another order. Open the order again and check the available credit.', 409);
      }
      // PO numbers are always generated here, inside the create transaction —
      // never accepted from the client. A client-supplied number can't be
      // trusted as authoritative: it can go stale (computed before other POs
      // were created), collide across browsers/sessions, or simply be wrong.
      // generatePONumber() is the single atomic, collision-safe generator
      // (see NumberSequence-backed nextPOSequence below); every PO, from
      // every caller, gets its number from it and only from it.
      const poNumber = await ProcurementService.generatePONumber(tx);

      const po = await tx.procurementOrder.create({
        data: {
          poNumber,
          createdAt: now,
          vendorId: data.vendorId,
          franchiseId: data.franchiseId || branchId,
          warehouseId: data.warehouseId || null,
          purchaseType: (data.purchaseType as any) || 'RAW_MATERIAL',
          subtotal: totalSubtotal,
          cgst: totalCGST,
          sgst: totalSGST,
          igst: totalIGST,
          discountAmount,
          freightCost,
          totalAmount,
          advancePaid: providedAmount, // Real money provided
          // ALL advance attributed to this PO is reserved against it — both the
          // pre-existing credit spent here (appliedFromCredit) and the fresh
          // cash paid now (newMoneyPayment). Reserving only the credit part let
          // getAvailableAdvance() offer the fresh cash to other POs again, and
          // left the bill's outstanding un-netted of this advance (overpayment
          // risk). Released automatically when the PO is CANCELLED/CLOSED.
          advanceApplied: providedAmount,
          paid: providedAmount,
          balance: totalAmount - providedAmount,
          expectedDeliveryDate: deliveryDate,
          notes: data.notes,
          internalNotes: data.internalNotes,
          vendorNotes: data.vendorNotes,
          deliveryInstructions: data.deliveryInstructions,
          paymentTerms,
          status: savedPOStatus(data.status) as any,
          poItems: {
            create: poItemsData.map((item) => ({
              inventoryItemId: item.inventoryItemId,
              productId: item.productId,
              isBulk: item.isBulk,
              itemName: item.itemName,
              gstRate: item.gstRate,
              quantity: item.quantity,
              receivedQty: 0,
              pendingQty: item.quantity,
              price: item.price,
              unit: item.unit,
              subtotal: item.subtotal,
              cgst: item.cgst,
              sgst: item.sgst,
              igst: item.igst,
              total: item.total
            }))
          }
        },
        include: { poItems: { include: { inventoryItem: true } }, vendor: true }
      });

      // NO LEDGER ENTRY ON PO CREATION FOR THE PURCHASE ITSELF (wait for GRN/Bill).
      // Fresh cash paid as advance right now DOES hit Ledger + Account — via
      // FinanceService.createPayment alone. It already creates the Payment
      // record, writes the VendorLedger DEBIT row, and adjusts the account
      // balance in one place; this used to ALSO do all three manually right
      // after, which duplicated the Payment row, duplicated the ledger row,
      // and double-deducted the account balance for the same advance.
      if (newMoneyPayment > 0) {
        const sourceAccount = advancePayment?.accountId || data.accountId;
        if (!sourceAccount) throw new Error('Source Account ID is required for advance payment.');

        // Payment row + vendor-ledger DEBIT + account debit (with balance
        // check) in this same transaction: if the account can't cover it,
        // the PO is not created either.
        const payment = await FinanceService.createPayment({
          tx,
          amount: newMoneyPayment,
          type: 'ADVANCE',
          flow: 'OUT',
          status: 'PAID',
          sourceAccount,
          method: advancePayment?.method || 'CASH',
          reference: advancePayment?.reference,
          sourceModule: 'PROCUREMENT',
          linkedDocType: 'PO',
          linkedDocId: advancePayment ? po.id : po.poNumber,
          entityType: 'VENDOR',
          entityId: data.vendorId,
          note: `Advance Payment for PO #${po.poNumber}`,
          createdBy: actor?.label || actor?.userId || 'SYSTEM_PO'
        });
        if (advancePayment) {
          await writeAuditLog(tx, {
            module: 'PURCHASE_ORDER',
            action: 'ADVANCE_RECORDED',
            recordId: po.id,
            newValue: { amount: newMoneyPayment, creditApplied: appliedFromCredit, paymentId: (payment as any)?.id, accountId: sourceAccount, paymentMode: advancePayment.method, paymentTerms, poNumber: po.poNumber },
            actor
          });
        }
      }

      // Existing credit spent on this PO is recorded on the PO itself
      // (advanceApplied, set above) — not as an extra offsetting VendorLedger
      // entry. Writing one here used to zero the vendor's ledger balance out
      // immediately, before the purchase liability it's meant to offset was
      // even recognized (that only happens later, at Bill approval), so the
      // balance overshot back up to the FULL gross amount once the Bill
      // posted instead of net of the advance. getAvailableAdvance() reads
      // ProcurementOrder.advanceApplied directly, so nothing else needs this
      // written to the ledger to know the credit is spoken for.

      // TRANSACTION SAFETY: Material linking must be inside the transaction
      for (const item of poItemsData) {
        await tx.vendorMaterial.upsert({
          where: { vendorId_materialId: { vendorId: data.vendorId, materialId: item.inventoryItemId } },
          update: { price: item.price, lastUpdated: new Date() },
          create: { vendorId: data.vendorId, materialId: item.inventoryItemId, price: item.price }
        });
        await tx.inventoryItem.update({
          where: { id: item.inventoryItemId },
          data: { vendorId: data.vendorId }
        });
      }

      await writeAuditLog(tx, {
        module: 'PURCHASE_ORDER',
        action: 'CREATED',
        recordId: po.id,
        newValue: { poNumber, status: po.status, vendorId: po.vendorId, totalAmount: po.totalAmount, advance: providedAmount, lines: poItemsData.length },
        actor
      });
      await syncVendorSettlement(tx, data.vendorId);
      return tx.procurementOrder.findUniqueOrThrow({ where: { id: po.id }, include: { poItems: { include: { inventoryItem: true } }, vendor: true } });
      }, { maxWait: 10000, timeout: 30000 });
    } catch (error: any) {
      if (error?.code === 'P2002' && error?.meta?.target?.includes?.('poNumber')) {
        throw new Error('Purchase Order number generation collided. Please try again.');
      }
      throw error;
    }
  }

  /**
   * Update a Purchase Order in place. Replaces the previous "delete + recreate"
   * workaround the frontend used (PurchaseFormContent.tsx), which lost the PO's id/
   * history and could orphan a linked GRN/Invoice. Blocked once the PO has any
   * GRN or Vendor Invoice against it, or is past the editable-status window —
   * at that point the commercial record is already in motion and must be
   * changed via cancellation/return flows instead of a silent edit.
   */
  static async updatePO(poId: string, data: {
    purchaseDate?: string;
    status?: string;
    vendorId?: string;
    franchiseId?: string;
    expectedDeliveryDate?: string;
    notes?: string;
    internalNotes?: string;
    vendorNotes?: string;
    deliveryInstructions?: string;
    warehouseId?: string;
    purchaseType?: string;
    discountAmount?: number;
    freightCost?: number;
    paymentTerms?: string;
    items?: Array<{ inventoryItemId: string; quantity: number; price: number; gstRate?: number; unit?: string; isBulk?: boolean; productId?: string }>;
    manualTax?: { cgst: number, sgst: number, igst: number };
  }, actor?: AuditActor) {
    return prisma.$transaction(async (tx) => {
      await lockVendorOfPO(tx, poId);
      const po = await tx.procurementOrder.findUnique({ where: { id: poId }, include: { poItems: true } });
      if (!po) throw new Error('Purchase Order not found');

      if (!['DRAFT', 'PENDING_APPROVAL', 'APPROVED'].includes(po.status)) {
        throw new Error(`Cannot edit a PO in status ${po.status}. Cancel or return it instead.`);
      }
      const [grnCount, invoiceCount] = await Promise.all([
        tx.goodsReceipt.count({ where: { poId } }),
        tx.vendorInvoice.count({ where: { poId } })
      ]);
      if (grnCount > 0 || invoiceCount > 0) {
        throw new Error('Cannot edit a PO that already has a Goods Receipt or Vendor Invoice against it.');
      }

      const updateData: any = {};
      validatePurchaseDate(data.purchaseDate, purchaseBusinessDate(po.createdAt));
      if (data.status !== undefined) {
        const status = savedPOStatus(data.status);
        if (!['DRAFT', 'APPROVED'].includes(status)) throw new Error('Save a PO as Draft or Ready for Receipt. Receipt status is maintained by GRN.');
        if (status === 'DRAFT' && po.status !== 'DRAFT') throw new Error('A saved PO cannot be moved back to Draft.');
        updateData.status = status;
      }
      if (data.vendorId) {
        const newVendor = await tx.vendor.findUnique({ where: { id: data.vendorId }, select: { id: true, status: true } });
        if (!newVendor) throw new Error('Vendor not found.');
        if (newVendor.status !== 'ACTIVE') {
          throw new Error('This vendor is blocked and cannot be used for Purchase Orders.');
        }
        if (data.vendorId !== po.vendorId && ((po.paid || 0) > 0 || (po.advancePaid || 0) > 0)) {
          throw new AppError('This order has an advance paid to its vendor, so the vendor cannot be changed. Cancel the advance payment first, or cancel this order and raise a new one.', 409);
        }
        updateData.vendorId = data.vendorId;
      }
      // The order stays with the branch it was raised for: the vendor and the
      // warehouse it is moved to must both be that branch's.
      const orderVendor = await tx.vendor.findUnique({ where: { id: po.vendorId }, select: { franchiseId: true } });
      const branchId = orderVendor?.franchiseId ?? null;
      await assertSameBooks(tx, data.vendorId || po.vendorId, { franchiseId: branchId, warehouseId: data.warehouseId });
      if (data.franchiseId !== undefined) await assertSameBooks(tx, po.vendorId, { franchiseId: data.franchiseId || null });
      if (branchId && ['FINISHED_GOOD', 'FINISHED_GOODS'].includes(String(data.purchaseType || ''))) throw new AppError(FINISHED_GOODS_FROM_HQ, 400);
      if (data.warehouseId !== undefined) updateData.warehouseId = data.warehouseId || null;
      if (data.purchaseType !== undefined) updateData.purchaseType = data.purchaseType;
      if (data.expectedDeliveryDate !== undefined) {
        const unchanged = po.expectedDeliveryDate && purchaseDateValue(data.expectedDeliveryDate,'Expected Delivery') === purchaseBusinessDate(po.expectedDeliveryDate);
        if (!unchanged || (po.status === 'DRAFT' && data.status === 'APPROVED')) updateData.expectedDeliveryDate = validateDeliveryDate(data.expectedDeliveryDate, purchaseBusinessDate(po.createdAt));
      } else if (po.status === 'DRAFT' && data.status === 'APPROVED') {
        updateData.expectedDeliveryDate = validateDeliveryDate(po.expectedDeliveryDate?.toISOString(), purchaseBusinessDate(po.createdAt));
      }
      if (data.notes !== undefined) updateData.notes = data.notes;
      if (data.internalNotes !== undefined) updateData.internalNotes = data.internalNotes;
      if (data.vendorNotes !== undefined) updateData.vendorNotes = data.vendorNotes;
      if (data.deliveryInstructions !== undefined) updateData.deliveryInstructions = data.deliveryInstructions;
      if (data.paymentTerms !== undefined) updateData.paymentTerms = normalizePaymentTerms(data.paymentTerms);

      if (data.items && data.items.length > 0) {
        const [vendorForTax, sellerState] = await Promise.all([
          tx.vendor.findUnique({ where: { id: data.vendorId || po.vendorId }, select: { state: true } }),
          resolveSellerState(po.franchiseId || branchId)
        ]);

        const purchaseType = (data.purchaseType as string) || (po.purchaseType as string) || 'RAW_MATERIAL';
        const isFinishedGoodsPO = purchaseType === 'FINISHED_GOOD' || purchaseType === 'FINISHED_GOODS';
        const isRawMaterialPO = purchaseType === 'RAW_MATERIAL';

        const poItemsData = await Promise.all(data.items.map(async (rawItem) => {
          let item = { ...rawItem };
          let inventoryItem = item.inventoryItemId
            ? await tx.inventoryItem.findUnique({ where: { id: item.inventoryItemId } })
            : null;

          if (branchId) await assertNoProductLine(tx, item);
          if (!inventoryItem && item.productId) {
            const prod = await tx.product.findUnique({ where: { id: item.productId } });
            if (prod) {
              if (item.isBulk) {
                const baseCode = prod.sku || prod.name;
                const bulkSku = baseCode.toUpperCase().endsWith('-BULK') ? baseCode.toUpperCase() : `${baseCode.toUpperCase()}-BULK`;
                const bulkName = prod.name.endsWith(' - Bulk') ? prod.name : `${prod.name} - Bulk`;
                inventoryItem = await tx.inventoryItem.findFirst({
                  where: { franchiseId: null, OR: [{ sku: bulkSku }, { name: bulkName }] }
                });
                if (!inventoryItem) {
                  inventoryItem = await tx.inventoryItem.create({
                    data: {
                      name: bulkName,
                      sku: bulkSku,
                      category: 'SEMI_FINISHED',
                      currentStock: 0,
                      unit: item.unit || 'KG',
                      minimumStock: 5,
                    }
                  });
                }
              } else {
                inventoryItem = await tx.inventoryItem.findFirst({
                  where: { franchiseId: null, OR: [{ sku: prod.sku || undefined }, { name: prod.name }] }
                });
                if (!inventoryItem) {
                  inventoryItem = await tx.inventoryItem.create({
                    data: {
                      name: prod.name,
                      sku: prod.sku || `FG-${prod.name.substring(0, 4).toUpperCase()}`,
                      category: 'FINISHED_GOOD',
                      currentStock: 0,
                      unit: item.unit || 'PC',
                      minimumStock: 10,
                    }
                  });
                }
              }
              item.inventoryItemId = inventoryItem.id;
            }
          }

          if (!inventoryItem) throw new AppError('An item on this order is no longer in inventory. Remove it and select the material again.', 400);
          inventoryItem = await ProcurementService.ownStockItem(tx, branchId, inventoryItem);

          if (isRawMaterialPO && inventoryItem?.category === 'FINISHED_GOOD') {
            throw new Error(`"${inventoryItem.name}" is a Finished Good and cannot be purchased on a Raw Material PO — select Finished Goods purchase type.`);
          }
          if (isFinishedGoodsPO && inventoryItem?.category === 'RAW_MATERIAL') {
            throw new Error(`"${inventoryItem.name}" is a Raw Material and cannot be purchased on a Finished Goods PO — select Raw Material purchase type.`);
          }

          assertOrderUnit(inventoryItem!, item.unit, item.quantity);

          const gstRate = purchaseGstRate(item.gstRate, inventoryItem?.name || 'PO line');
          const subtotal = item.quantity * item.price;
          const split = computeGstFromRate(subtotal, gstRate, vendorForTax?.state, sellerState);
          return {
            inventoryItemId: inventoryItem?.id || item.inventoryItemId,
            productId: item.productId || null,
            isBulk: Boolean(item.isBulk),
            itemName: inventoryItem?.name || 'Unknown Material',
            gstRate,
            quantity: item.quantity,
            receivedQty: 0,
            pendingQty: item.quantity,
            price: item.price,
            unit: item.unit || inventoryItem?.unit || 'UNIT',
            subtotal,
            cgst: split.cgst,
            sgst: split.sgst,
            igst: split.igst,
            total: subtotal + split.taxAmount
          };
        }));

        ProcurementService.assertDistinctLines(poItemsData);
        const totalSubtotal = poItemsData.reduce((acc, item) => acc + item.subtotal, 0);
        const totalCGST = poItemsData.reduce((acc, item) => acc + item.cgst, 0);
        const totalSGST = poItemsData.reduce((acc, item) => acc + item.sgst, 0);
        const totalIGST = poItemsData.reduce((acc, item) => acc + item.igst, 0);
        validateTaxTotals(data.manualTax, {cgst:totalCGST,sgst:totalSGST,igst:totalIGST});

        const discount = data.discountAmount !== undefined ? Number(data.discountAmount) : (po.discountAmount || 0);
        if (isNaN(discount) || !isFinite(discount) || discount < 0) {
          throw new Error('Discount must be a valid non-negative number.');
        }
        if (discount > totalSubtotal) {
          throw new Error('Discount cannot exceed subtotal.');
        }

        const freight = data.freightCost !== undefined ? Number(data.freightCost) : (po.freightCost || 0);
        if (isNaN(freight) || !isFinite(freight) || freight < 0) {
          throw new Error('Freight cost must be a valid non-negative number.');
        }
        const totalAmount = Number(Math.max(0, totalSubtotal + totalCGST + totalSGST + totalIGST - discount + freight).toFixed(2));

        await tx.procurementOrderItem.deleteMany({ where: { poId } });

        updateData.subtotal = totalSubtotal;
        updateData.cgst = totalCGST;
        updateData.sgst = totalSGST;
        updateData.igst = totalIGST;
        updateData.discountAmount = discount;
        updateData.freightCost = freight;
        updateData.totalAmount = totalAmount;
        updateData.balance = Math.max(0, totalAmount - po.paid);
        updateData.poItems = { create: poItemsData };

        // Item price changes should be reflected in the vendor's price list too,
        // same as at PO creation time.
        for (const item of poItemsData) {
          await tx.vendorMaterial.upsert({
            where: { vendorId_materialId: { vendorId: data.vendorId || po.vendorId, materialId: item.inventoryItemId } },
            update: { price: item.price, lastUpdated: new Date() },
            create: { vendorId: data.vendorId || po.vendorId, materialId: item.inventoryItemId, price: item.price }
          });
        }
      } else if (data.discountAmount !== undefined || data.freightCost !== undefined) {
        const discount = data.discountAmount !== undefined ? Number(data.discountAmount) : (po.discountAmount || 0);
        if (isNaN(discount) || !isFinite(discount) || discount < 0) {
          throw new Error('Discount must be a valid non-negative number.');
        }
        if (discount > po.subtotal) {
          throw new Error('Discount cannot exceed subtotal.');
        }

        const freight = data.freightCost !== undefined ? Number(data.freightCost) : (po.freightCost || 0);
        if (isNaN(freight) || !isFinite(freight) || freight < 0) {
          throw new Error('Freight cost must be a valid non-negative number.');
        }

        const totalAmount = Number(Math.max(0, po.subtotal + po.cgst + po.sgst + po.igst - discount + freight).toFixed(2));
        updateData.discountAmount = discount;
        updateData.freightCost = freight;
        updateData.totalAmount = totalAmount;
        updateData.balance = Math.max(0, totalAmount - po.paid);
      }

      if (updateData.totalAmount !== undefined && updateData.totalAmount < (po.paid || 0) - 0.01) {
        throw new AppError(`The new total ₹${updateData.totalAmount} is less than the ₹${po.paid} already paid on this order. Cancel the advance payment first.`, 409);
      }

      const updated = await tx.procurementOrder.update({
        where: { id: poId },
        data: updateData,
        include: { vendor: true, poItems: { include: { inventoryItem: true } } }
      });
      const brief = (order: any) => ({
        status: order.status, vendorId: order.vendorId, totalAmount: order.totalAmount,
        lines: order.poItems.map((i: any) => ({ item: i.itemName, quantity: i.quantity, unit: i.unit, price: i.price, gstRate: i.gstRate }))
      });
      await writeAuditLog(tx, { module: 'PURCHASE_ORDER', action: 'UPDATED', recordId: poId, oldValue: brief(po), newValue: { poNumber: po.poNumber, ...brief(updated) }, actor });
      return updated;
    }, { maxWait: 10000, timeout: 30000 });
  }

  /** The stock record an order line posts to: always the same branch's as the order. */
  private static async ownStockItem(db: any, branchId: string | null, item: any) {
    if (branchId) return branchMaterial(db, branchId, item);
    if (await branchIdOf(item.franchiseId, db)) throw new AppError(`"${item.name}" belongs to a branch. Select HQ's own item.`, 400);
    return item;
  }

  private static assertDistinctLines(lines: Array<{ inventoryItemId: string; itemName: string }>) {
    const seen = new Set<string>();
    for (const line of lines) {
      if (seen.has(line.inventoryItemId)) throw new AppError(`"${line.itemName}" is on this order more than once. Merge the lines.`, 400);
      seen.add(line.inventoryItemId);
    }
  }

  static async linkMaterialToVendor(vendorId: string, materialId: string, price?: number, quantity?: number) {
    const [vendor, material] = await Promise.all([
      prisma.vendor.findUnique({ where: { id: vendorId }, select: { franchiseId: true } }),
      prisma.inventoryItem.findUnique({ where: { id: materialId } })
    ]);
    if (!vendor || !material) throw new AppError('Vendor or material not found.', 404);
    if (vendor.franchiseId !== await branchIdOf(material.franchiseId)) throw new AppError('The vendor and the material belong to different branches.', 400);
    if (vendor.franchiseId) await assertBranchMayBuy(prisma, material);
    await prisma.vendorMaterial.upsert({
      where: { vendorId_materialId: { vendorId, materialId } },
      update: { price, quantity, lastUpdated: new Date() },
      create: { vendorId, materialId, price, quantity }
    });
    return prisma.inventoryItem.update({
      where: { id: materialId },
      data: { vendorId }
    });
  }

  /**
   * Record an advance paid to the vendor against an open PO (audit H-04).
   *
   * The previous version only wrote a vendor-ledger DEBIT: no Payment row and
   * no cash/bank movement, so the cash book was overstated by every advance.
   * Now the money moves through FinanceService.createPayment (Payment row,
   * vendor-ledger DEBIT, source-account debit with balance check), the advance
   * is reserved against this PO (advanceApplied), and the call is limited to
   * POs that are still open and to the PO's unpaid balance. Row-locked and
   * audited. Cancelling the resulting payment reverses all of it.
   */
  static async recordAdvancePayment(poId: string, input: { amount: unknown; accountId?: unknown; paymentMode?: unknown; reference?: unknown; actor?: AuditActor }) {
    const amount = typeof input.amount === 'number' ? input.amount : Number(input.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new AppError('Advance amount must be a number greater than zero.', 400);
    if (typeof input.accountId !== 'string' || !input.accountId) throw new AppError('Select the account the advance is paid from.', 400);
    const method = typeof input.paymentMode === 'string' && input.paymentMode ? input.paymentMode.toUpperCase() : 'CASH';

    return prisma.$transaction(async (tx) => {
      await lockVendorOfPO(tx, poId);
      const locked: any[] = await tx.$queryRaw`SELECT id FROM "ProcurementOrder" WHERE id = ${poId} FOR UPDATE`;
      if (!locked.length) throw new AppError('Purchase Order not found', 404);
      const po = await tx.procurementOrder.findUniqueOrThrow({ where: { id: poId } });
      if (!PO_ADVANCE_STATUSES.includes(po.status)) {
        throw new AppError(`An advance can only be recorded on an open purchase order (this one is ${po.status}). Pay received goods against their bill instead.`, 409);
      }
      const unpaid = Number((po.totalAmount - (po.paid || 0)).toFixed(2));
      if (amount > unpaid + 0.01) {
        throw new AppError(`Advance of ₹${amount} exceeds the PO's unpaid balance of ₹${Math.max(0, unpaid).toFixed(2)}.`, 400);
      }

      const payment = await FinanceService.createPayment({
        tx,
        amount,
        type: 'ADVANCE',
        flow: 'OUT',
        status: 'PAID',
        sourceAccount: input.accountId,
        method,
        reference: typeof input.reference === 'string' && input.reference.trim() ? input.reference.trim().slice(0, 120) : undefined,
        sourceModule: 'PROCUREMENT',
        linkedDocType: 'PO',
        linkedDocId: po.id,
        entityType: 'VENDOR',
        entityId: po.vendorId,
        note: `Advance Payment for PO #${po.poNumber || po.id.substring(0, 8)}`,
        createdBy: input.actor?.label || input.actor?.userId || 'PROCUREMENT_MODULE'
      });

      const newPaid = Number(((po.paid || 0) + amount).toFixed(2));
      await tx.procurementOrder.update({
        where: { id: poId },
        data: {
          advancePaid: { increment: amount },
          advanceApplied: { increment: amount },
          paid: newPaid,
          balance: Math.max(0, Number((po.totalAmount - newPaid).toFixed(2))),
        }
      });
      await syncVendorSettlement(tx, po.vendorId);
      const updated = await tx.procurementOrder.findUniqueOrThrow({ where: { id: poId }, include: { poItems: { include: { inventoryItem: true } }, vendor: true } });

      await writeAuditLog(tx, {
        module: 'PURCHASE_ORDER',
        action: 'ADVANCE_RECORDED',
        recordId: poId,
        newValue: { amount, paymentId: payment.id, accountId: input.accountId, poNumber: po.poNumber },
        actor: input.actor
      });
      return updated;
    });
  }

  /**
   * Short-close a partially received PO (audit F-03 / M-04): the vendor will
   * not deliver the rest. The undelivered balance is cancelled with a
   * mandatory reason; the PO moves to RECEIVED (fulfilled as far as it goes),
   * so no further GRN can be raised and normal bill payment settles it.
   * Pending GRNs are cancelled. Advance reserved beyond what the posted bills
   * have absorbed is released back to vendor credit. Nothing is posted to the
   * vendor ledger — liability already exists only for what was billed.
   */
  static async shortClosePO(poId: string, opts: { reason?: unknown; actor?: AuditActor } = {}) {
    const reason = typeof opts.reason === 'string' ? opts.reason.trim() : '';
    if (reason.length < 3) throw new AppError('A short-close reason (at least 3 characters) is required.', 400);

    return prisma.$transaction(async (tx) => {
      await lockVendorOfPO(tx, poId);
      const locked: any[] = await tx.$queryRaw`SELECT id FROM "ProcurementOrder" WHERE id = ${poId} FOR UPDATE`;
      if (!locked.length) throw new AppError('Purchase Order not found', 404);
      const po = await tx.procurementOrder.findUniqueOrThrow({ where: { id: poId } });
      if (po.shortClosedAt) throw new AppError('This purchase order is already short-closed.', 409);
      const postedReceipts = await tx.goodsReceipt.count({ where: { poId, status: 'COMPLETED' } });
      if (!isPOReceiptEligible(po.status) || postedReceipts === 0) {
        throw new AppError(postedReceipts === 0
          ? 'Nothing has been received on this purchase order yet — cancel it instead of short-closing.'
          : `A ${po.status} purchase order cannot be short-closed.`, 409);
      }

      const pendingGrns = await tx.goodsReceipt.updateMany({ where: { poId, status: 'PENDING' }, data: { status: 'CANCELLED' } });

      // Keep only the advance the posted bills actually absorbed reserved;
      // the rest becomes free vendor credit again.
      const billed = await tx.vendorInvoice.aggregate({ where: { poId }, _sum: { advanceApplied: true } });
      const keepReserved = Math.min(po.advanceApplied || 0, billed._sum.advanceApplied || 0);
      const bills = await tx.vendorInvoice.aggregate({ where: { poId }, _sum: { amount: true } });
      const billedTotal = bills._sum.amount || 0;

      await tx.procurementOrder.update({
        where: { id: poId },
        data: {
          status: 'RECEIVED',
          received: true,
          advanceApplied: keepReserved,
          balance: Math.max(0, Number((billedTotal - (po.paid || 0)).toFixed(2))),
          shortCloseReason: reason,
          shortClosedAt: new Date(),
          shortClosedBy: opts.actor?.userId || opts.actor?.label || null,
        }
      });
      // Undelivered balance is cancelled: PO lines' pendingQty becomes 0.
      await syncPOReceiptState(tx, poId);

      await writeAuditLog(tx, {
        module: 'PURCHASE_ORDER',
        action: 'SHORT_CLOSED',
        recordId: poId,
        oldValue: { status: po.status, advanceApplied: po.advanceApplied },
        newValue: { reason, pendingGrnsCancelled: pendingGrns.count, advanceReleased: Number(((po.advanceApplied || 0) - keepReserved).toFixed(2)), billedTotal },
        actor: opts.actor
      });

      // Only what was billed is owed now; with every bill paid the PO closes here.
      await syncVendorSettlement(tx, po.vendorId);
      return tx.procurementOrder.findUniqueOrThrow({ where: { id: poId }, include: { vendor: true, poItems: { include: { inventoryItem: true } } } });
    });
  }

  static async approvePO(poId: string, actor?: AuditActor) {
    return this.updatePOStatus(poId, 'APPROVED', actor);
  }

  static async updatePOStatus(poId: string, status: any, actor?: AuditActor) {
    return prisma.$transaction(async (tx) => {
      await lockVendorOfPO(tx, poId);
      const po = await tx.procurementOrder.findUnique({ where: { id: poId } });
      if (!po) throw new Error('Purchase Order not found');
      
      const updateData: any = { status };
      if (status === 'APPROVED') {
        if (!['PENDING_APPROVAL', 'APPROVED'].includes(po.status)) throw new Error('This PO cannot be approved. Complete drafts through the PO editor; finalized orders cannot be reopened.');
        const vendor = await tx.vendor.findUnique({ where: { id: po.vendorId }, select: { status: true } });
        if (vendor && vendor.status !== 'ACTIVE') {
          throw new Error('This vendor is blocked and cannot be used for Purchase Orders.');
        }
        updateData.approvedAt = new Date();
        updateData.approvedBy = actor?.userId || actor?.label || null; 
      }

      const updated = await tx.procurementOrder.update({
        where: { id: poId },
        data: updateData,
        include: { vendor: true, poItems: { include: { inventoryItem: true } } }
      });

      await writeAuditLog(tx, { module: 'PURCHASE_ORDER', action: `STATUS_${status}`, recordId: poId, oldValue: { status: po.status }, newValue: { status, poNumber: po.poNumber }, actor });

      // Approval alone never settles anything: an approved-but-unreceived PO
      // only shows as paid from payments/advances explicitly recorded on it
      // (see settleVendorOrders).
      if (status === 'RECEIVED') {
        await this.settleVendorOrders(po.vendorId, tx);
        return tx.procurementOrder.findUnique({
          where: { id: poId },
          include: { vendor: true, poItems: { include: { inventoryItem: true } } }
        });
      }

      return updated;
    });
  }

  static async applyAdvanceToPO(poId: string, actor?: AuditActor) {
    return prisma.$transaction(async (tx) => {
      await lockVendorOfPO(tx, poId);
      const po = await tx.procurementOrder.findUnique({
        where: { id: poId },
        include: { vendor: true }
      });
      if (!po) throw new Error('Purchase Order not found');

      // Includes this PO's own already-applied reservation in what counts as
      // "spent" — see getAvailableAdvance for why excluding it let the same
      // advance be applied to this PO twice.
      const availableAdvance = await this.getAvailableAdvance(po.vendorId, tx);
      if (availableAdvance <= 0) {
        throw new Error(`Vendor ${po.vendor.name} has no available advance balance.`);
      }

      const remainingDue = po.totalAmount - po.paid;
      if (remainingDue <= 0) throw new Error('This Purchase Order is already fully paid.');

      const amountToApply = Math.min(remainingDue, availableAdvance);
      const newPaid = po.paid + amountToApply;
      const newAdvanceApplied = (po.advanceApplied || 0) + amountToApply;

      // Advance consumption lives on the PO (advanceApplied), not as an
      // extra VendorLedger entry — see createPurchaseOrder's appliedFromCredit
      // comment for why a ledger write here corrupts the running balance.
      //
      // updateMany + a WHERE clause pinned to the `paid` value just read
      // (rather than a plain update-by-id) is an optimistic-concurrency
      // guard: if a second "Apply Advance" call for this same PO — or a
      // payment/settlement touching the same `paid` field — commits between
      // this transaction's read above and this write, `count` comes back 0
      // and this throws instead of silently applying advance a second time
      // on stale numbers.
      const result = await tx.procurementOrder.updateMany({
        where: { id: poId, paid: po.paid },
        data: {
          paid: newPaid,
          advanceApplied: newAdvanceApplied,
          balance: po.totalAmount - newPaid,
          status: (po.totalAmount - newPaid <= 0 && po.status === 'RECEIVED') ? 'CLOSED' : po.status
        }
      });
      if (result.count === 0) {
        throw new Error('This Purchase Order was updated by another request — please retry.');
      }
      await writeAuditLog(tx, { module: 'PURCHASE_ORDER', action: 'ADVANCE_APPLIED', recordId: poId, newValue: { amount: amountToApply, poNumber: po.poNumber }, actor });
      await syncVendorSettlement(tx, po.vendorId);

      return tx.procurementOrder.findUnique({
        where: { id: poId },
        include: { vendor: true, poItems: { include: { inventoryItem: true } } }
      });
    });
  }

  /**
   * Aggregates a PO's own actual-commercial fields (subtotal/GST/discount/
   * freight/total) from its VendorInvoice rows — those are already computed
   * from the GRN's actual price via VendorInvoiceService.computeCommercialsFromPO
   * at GRN-approval or bill-generation time, so this reuses that existing
   * source rather than re-deriving a second commercial calculation. With no
   * invoice yet (nothing received/billed), the actual figures equal the
   * PO's own — there's nothing else to show yet. The PO's own
   * subtotal/cgst/sgst/igst/discountAmount/freightCost/totalAmount fields
   * are never read from here into a mutation — this only adds new `actual*`
   * fields alongside them.
   */
  private static withActualCommercials(po: any, livePaid: number, returned: Map<string, number>) {
    const invoices = po.invoices || [];
    const hasActualInvoice = invoices.length > 0;
    const sumInv = (field: string) => invoices.reduce((s: number, inv: any) => s + (inv[field] || 0), 0);

    const actualSubtotal = hasActualInvoice ? sumInv('subtotal') : (po.subtotal || 0);
    const actualCgst = hasActualInvoice ? sumInv('cgst') : (po.cgst || 0);
    const actualSgst = hasActualInvoice ? sumInv('sgst') : (po.sgst || 0);
    const actualIgst = hasActualInvoice ? sumInv('igst') : (po.igst || 0);
    const actualDiscountAmount = hasActualInvoice ? sumInv('discountAmount') : (po.discountAmount || 0);
    const actualFreightCost = hasActualInvoice ? sumInv('freightCost') : (po.freightCost || 0);
    const actualTotalAmount = hasActualInvoice ? sumInv('amount') : po.totalAmount;

    // Outstanding is computed PER INVOICE from its own amount/advanceApplied/
    // actual payments — never from ProcurementOrder.paid. That field is
    // capped at po.totalAmount by unrelated PO-level payment bookkeeping
    // (recordAdvancePayment/applyAdvanceToPO use Math.min(po.totalAmount, ...)),
    // so once the real invoice total (GRN-actual-price-derived) exceeds the
    // PO's own total, po.paid silently understates what was actually paid —
    // confirmed against a live PO where the vendor was paid the full actual
    // ₹393.75 (ledger balance 0) but po.paid had only recorded ₹341.25.
    const actualBalanceDue = hasActualInvoice
      ? Number(invoices.reduce((sum: number, inv: any) => {
          const paidOnInvoice = (inv.payments || [])
            .filter((p: any) => !p.isCancelled && p.status === 'PAID')
            .reduce((s: number, p: any) => s + (p.paidAmount || 0), 0);
          return sum + billOutstanding(inv, paidOnInvoice, returned.get(inv.id) || 0);
        }, 0).toFixed(2))
      : Math.max(0, Number((po.totalAmount - livePaid).toFixed(2)));

    return {
      hasActualInvoice,
      actualSubtotal: Number(actualSubtotal.toFixed(2)),
      actualCgst: Number(actualCgst.toFixed(2)),
      actualSgst: Number(actualSgst.toFixed(2)),
      actualIgst: Number(actualIgst.toFixed(2)),
      actualDiscountAmount: Number(actualDiscountAmount.toFixed(2)),
      actualFreightCost: Number(actualFreightCost.toFixed(2)),
      actualTotalAmount: Number(actualTotalAmount.toFixed(2)),
      actualBalanceDue
    };
  }

  static async getPurchaseOrders(scope: VendorScope = {}) {
    const orders = await prisma.procurementOrder.findMany({
      where: { vendor: scope },
      include: {
        vendor: true,
        poItems: { include: { inventoryItem: true } },
        goodsReceipts: { include: { items: true } },
        purchaseReturns: { where: { status: 'COMPLETED', returnSource: 'GRN_REJECTION' }, include: { items: true } },
        warehouse: true,
        franchise: true,
        invoices: { include: { payments: true } }
      },
      orderBy: { createdAt: 'desc' }
    });
    const returned = await returnedByBill(prisma, { vendor: scope });
    return orders.map((po: any) => {
      // po.paid is maintained by every real payment/advance path. The old
      // max() against this PO's CREDIT ledger rows picked up the cancel /
      // delete "Reversal of PO" adjustments (the only CREDIT rows keyed by
      // po.id — payments are keyed by payment id), which made a cancelled
      // PO show as fully Paid.
      const livePaid = po.paid || 0;

      // Calculate fulfillment stats (Support both structured poItems and legacy JSON items)
      let totalItemsCount = 0;
      if (po.poItems && po.poItems.length > 0) {
        totalItemsCount = po.poItems.reduce((sum: number, item: any) => sum + (item.quantity || 0), 0);
      } else if (Array.isArray(po.items)) {
        totalItemsCount = po.items.reduce((sum: number, item: any) => sum + (Number(item.quantity) || 0), 0);
      }

      let receivedItemsCount = 0;
      let allFulfilled = false;
      if (po.poItems && po.poItems.length > 0) {
        const acceptedByMaterial = new Map<string, number>();
        for (const grn of (po.goodsReceipts || [])) {
          if (grn.status !== 'COMPLETED') continue;
          for (const item of (grn.items || [])) {
            if (!item.materialId) continue;
            acceptedByMaterial.set(item.materialId, (acceptedByMaterial.get(item.materialId) || 0) + (item.acceptedQty || 0));
          }
        }
        const returnedByName = new Map<string, number>();
        for (const purchaseReturn of (po.purchaseReturns || [])) {
          for (const item of (purchaseReturn.items || [])) {
            const key = (item.itemName || '').toLowerCase().trim();
            if (key) returnedByName.set(key, (returnedByName.get(key) || 0) + (item.quantity || 0));
          }
        }
        allFulfilled = po.poItems.every((item: any) => {
          const accepted = acceptedByMaterial.get(item.inventoryItemId) || 0;
          const key = (item.itemName || item.inventoryItem?.name || '').toLowerCase().trim();
          const returned = returnedByName.get(key) || 0;
          const fulfilled = Math.min(item.quantity || 0, accepted + returned);
          receivedItemsCount += fulfilled;
          return fulfilled + 0.0001 >= (item.quantity || 0);
        });
      } else {
        receivedItemsCount = (po.goodsReceipts || []).reduce((sum: number, grn: any) => {
          const grnTotal = (grn.items || []).reduce((lineSum: number, item: any) => lineSum + (item.acceptedQty || 0), 0);
          return sum + grnTotal;
        }, 0);
        allFulfilled = totalItemsCount > 0 && receivedItemsCount + 0.0001 >= totalItemsCount;
      }

      const effectiveStatus = allFulfilled && isPOReceiptEligible(po.status) ? 'RECEIVED' : po.status;
      return {
        ...po,
        status: effectiveStatus,
        canReceive: isPOReceiptEligible(effectiveStatus) && !allFulfilled && totalItemsCount > receivedItemsCount,
        received: allFulfilled || po.received,
        paid: livePaid,
        balanceDue: po.invoices?.length ? Math.max(0, po.balance || 0) : Math.max(0, Number((po.totalAmount - livePaid).toFixed(2))),
        totalItemsCount,
        receivedItemsCount,
        ...this.withActualCommercials(po, livePaid, returned)
      };
    });
  }

  static async getPurchaseOrderById(id: string) {
    const po = await prisma.procurementOrder.findUnique({
      where: { id },
      include: {
        vendor: true,
        poItems: { include: { inventoryItem: true } },
        goodsReceipts: { include: { items: true } },
        purchaseReturns: { where: { status: 'COMPLETED', returnSource: 'GRN_REJECTION' }, include: { items: true } },
        warehouse: true,
        franchise: true,
        invoices: { include: { payments: true } }
      }
    });
    if (!po) return null;

    // See getPurchaseOrders — po.paid only; CREDIT rows keyed by po.id are
    // cancel/delete reversals, not payments.
    const livePaid = po.paid || 0;

    return {
      ...po,
      paid: livePaid,
      balanceDue: po.invoices.length ? Math.max(0, po.balance || 0) : Math.max(0, Number((po.totalAmount - livePaid).toFixed(2))),
      ...this.withActualCommercials(po, livePaid, await returnedByBill(prisma, { vendorId: po.vendorId }))
    };
  }

  /**
   * Cancel a PO (audit C-05).
   *
   * A PO posts NO vendor liability (liability is recognised only when a bill
   * is created from an approved GRN), so cancelling one must not touch the
   * vendor ledger. The previous version wrote a CREDIT of the full PO value —
   * a phantom payable — with balanceAfterTransaction left at 0, corrupting the
   * running balance, and allowed cancelling partially received / billed POs.
   *
   * Now: a reason is mandatory; only POs with no posted receipt and no bill
   * can be cancelled; pending (unapproved) GRNs are cancelled with it; any
   * advance paid stays in the vendor ledger as vendor credit (advance reserved
   * on a CANCELLED PO is released automatically by getAvailableAdvance /
   * settleVendorOrders). Row-locked, transactional, audited.
   */
  static async cancelPO(poId: string, opts: { reason?: unknown; actor?: AuditActor } = {}) {
    const reason = typeof opts.reason === 'string' ? opts.reason.trim() : '';
    if (reason.length < 3) {
      throw new AppError('A cancellation reason (at least 3 characters) is required.', 400);
    }
    return prisma.$transaction(async (tx) => {
      await lockVendorOfPO(tx, poId);
      const locked: any[] = await tx.$queryRaw`SELECT id FROM "ProcurementOrder" WHERE id = ${poId} FOR UPDATE`;
      if (!locked.length) throw new AppError('Purchase Order not found', 404);
      const po = await tx.procurementOrder.findUniqueOrThrow({ where: { id: poId } });

      if (po.status === 'CANCELLED') throw new AppError('PO is already cancelled', 409);
      if (!PO_CANCELLABLE_STATUSES.includes(po.status)) {
        throw new AppError(`A ${po.status} purchase order cannot be cancelled: goods have been received or billed. Use a purchase return for received goods.`, 409);
      }
      const [postedReceipts, bills] = await Promise.all([
        tx.goodsReceipt.count({ where: { poId, status: 'COMPLETED' } }),
        tx.vendorInvoice.count({ where: { poId } }),
      ]);
      if (postedReceipts > 0 || bills > 0) {
        throw new AppError('This purchase order already has an approved goods receipt or a vendor bill and cannot be cancelled. Use a purchase return instead.', 409);
      }

      const pendingGrns = await tx.goodsReceipt.updateMany({ where: { poId, status: 'PENDING' }, data: { status: 'CANCELLED' } });

      const cancelled = await tx.procurementOrder.update({
        where: { id: poId },
        data: { status: 'CANCELLED', cancelReason: reason, cancelledAt: new Date(), cancelledBy: opts.actor?.userId || opts.actor?.label || null },
        include: { vendor: true, poItems: { include: { inventoryItem: true } } }
      });

      await writeAuditLog(tx, {
        module: 'PURCHASE_ORDER',
        action: 'CANCELLED',
        recordId: poId,
        oldValue: { status: po.status, totalAmount: po.totalAmount, advancePaid: po.advancePaid, advanceApplied: po.advanceApplied },
        newValue: { status: 'CANCELLED', reason, pendingGrnsCancelled: pendingGrns.count, poNumber: po.poNumber },
        actor: opts.actor
      });
      // The advance kept for this order is free again and may settle open bills.
      await syncVendorSettlement(tx, po.vendorId);
      return cancelled;
    });
  }

  /**
   * Hard delete is allowed only for a DRAFT PO with nothing attached (no
   * receipts, bills, payments, returns or lots) — i.e. one that never had any
   * operational or financial effect. Everything else must be cancelled with a
   * reason so its history is preserved (audit C-05). Never posts to the
   * vendor ledger.
   */
  static async deletePO(poId: string, actor?: AuditActor) {
    return prisma.$transaction(async (tx) => {
      const locked: any[] = await tx.$queryRaw`SELECT id FROM "ProcurementOrder" WHERE id = ${poId} FOR UPDATE`;
      if (!locked.length) throw new AppError('Purchase Order not found', 404);
      const po = await tx.procurementOrder.findUniqueOrThrow({ where: { id: poId } });

      const linkedDocIds = [po.id, ...(po.poNumber ? [po.poNumber] : [])];
      const [grns, bills, payments, returns, lots, expenses] = await Promise.all([
        tx.goodsReceipt.count({ where: { poId } }),
        tx.vendorInvoice.count({ where: { poId } }),
        tx.payment.count({ where: { linkedDocId: { in: linkedDocIds } } }),
        tx.purchaseReturn.count({ where: { procurementOrderId: poId } }),
        tx.inventoryBatch.count({ where: { procurementOrderId: poId } }),
        tx.expense.count({ where: { purchaseOrderId: poId } }),
      ]);
      const hasHistory = grns + bills + payments + returns + lots + expenses > 0 || (po.advancePaid || 0) > 0 || (po.paid || 0) > 0;
      if (po.status !== 'DRAFT' || hasHistory) {
        throw new AppError('Only an untouched Draft purchase order can be deleted. Cancel this purchase order with a reason instead.', 409);
      }

      await writeAuditLog(tx, {
        module: 'PURCHASE_ORDER',
        action: 'DELETED',
        recordId: poId,
        oldValue: { poNumber: po.poNumber, status: po.status, totalAmount: po.totalAmount, vendorId: po.vendorId },
        actor
      });
      await tx.procurementOrderItem.deleteMany({ where: { poId } });
      return tx.procurementOrder.delete({ where: { id: poId } });
    });
  }

  /**
   * Disabled. This legacy path used to write VendorLedger directly from the
   * PO's own price/quantity, bypassing GRN → VendorInvoice →
   * recognizeLiability entirely — an unguarded second liability-posting
   * route with no idempotency check shared with recognizeLiability's
   * invoiceId guard. Nothing in the current frontend calls it. The only
   * supported receiving path is:
   * POST /api/grn/from-po/:poId → PATCH /api/grn/:id/approve.
   */
  static async receiveGoods(poId: string): Promise<any> {
    throw new Error('This legacy direct-receive endpoint is disabled. Use the GRN flow instead: create a GRN from the PO, then approve it.');
  }

  static async filterVendors(filters: any, scope: VendorScope = {}) {
    const vendors = await this.getVendors(scope);
    return vendors.filter(v => {
      if (filters.materialId) {
        if (!v.suppliedMaterials.some((m: any) => m.materialId === filters.materialId)) return false;
      }
      if (filters.balanceType === 'ADVANCE' && v.balance <= 0) return false;
      if (filters.balanceType === 'OWED' && v.balance >= 0) return false;
      if (filters.minPrice || filters.maxPrice) {
        const match = v.suppliedMaterials.some((m: any) => {
          if (filters.minPrice && (m.price || 0) < Number(filters.minPrice)) return false;
          if (filters.maxPrice && (m.price || 0) > Number(filters.maxPrice)) return false;
          return true;
        });
        if (!match) return false;
      }
      return true;
    });
  }

  static async getVendorsSummary(scope: VendorScope = {}) {
    try {
      const vendors = await this.getVendors(scope);
      const totalAdvance = vendors.reduce((s, v) => s + (v.advance || 0), 0);
      const totalDue = vendors.reduce((s, v) => s + (v.due || 0), 0);
      const totalPurchased = vendors.reduce((s, v) => s + (v.totalPurchased || 0), 0);
      return { 
        totalVendors: vendors.length, 
        totalOwed: totalDue, 
        totalAdvance, 
        totalMaterials: await prisma.vendorMaterial.count({ where: { vendor: scope } }).catch(() => 0),
        totalPurchased
      };
    } catch (e) {
      console.error('[ProcurementService] getVendorsSummary failed:', e);
      return { totalVendors: 0, totalOwed: 0, totalAdvance: 0, totalMaterials: 0, totalPurchased: 0 };
    }
  }

  static async getVendorLedger(vendorId: string, _filters: any = {}) {
    // Old data: a completed return that never reached the ledger is posted now.
    // Goods rejected at receipt are left out: they were never billed.
    const completed = await prisma.purchaseReturn.findMany({
      where: { vendorId, status: 'COMPLETED', returnSource: { not: 'GRN_REJECTION' } }, select: { id: true, returnNumber: true }
    });
    if (completed.length) {
      const rows = await prisma.vendorLedger.findMany({ where: { vendorId, referenceType: 'RETURN' }, select: { referenceId: true } });
      const posted = new Set(rows.map(r => r.referenceId));
      const missing = completed.filter(r => !posted.has(r.id) && !posted.has(r.returnNumber));
      if (missing.length) {
        await prisma.$transaction(async tx => {
          await lockVendor(tx, vendorId);
          for (const r of missing) await postPurchaseReturn(tx, r.id);
          await syncVendorSettlement(tx, vendorId);
        }).catch(err => console.error('[ProcurementService] posting missing returns failed:', err));
      }
    }

    const ledger = await prisma.vendorLedger.findMany({
      where: { vendorId },
      include: { invoice: true },
      orderBy: { createdAt: 'asc' }
    });

    const paymentIds = ledger
      .filter(e => (e.referenceType === 'PAYMENT' || e.referenceType === 'ADVANCE') && e.referenceId)
      .map(e => e.referenceId as string);

    const returnRefs = ledger
      .filter(e => (e.referenceType === 'RETURN' || (e.referenceType as any) === 'PURCHASE_RETURN') && e.referenceId)
      .map(e => e.referenceId as string);

    const [payments, returns] = await Promise.all([
      paymentIds.length > 0
        ? prisma.payment.findMany({
            where: { id: { in: paymentIds } },
            select: { id: true, paymentNumber: true, transactionRef: true }
          })
        : [],
      returnRefs.length > 0
        ? prisma.purchaseReturn.findMany({
            where: {
              OR: [
                { id: { in: returnRefs } },
                { returnNumber: { in: returnRefs } }
              ]
            },
            include: {
              procurementOrder: { include: { invoices: true } },
              items: true
            }
          })
        : []
    ]);

    const paymentMap = new Map<string, any>();
    payments.forEach((p: any) => paymentMap.set(p.id, p));
    const returnMap = new Map<string, any>();
    returns.forEach(r => {
      returnMap.set(r.id, r);
      returnMap.set(r.returnNumber, r);
    });
    
    // Always added up from the rows, so it ends at the vendor's real balance.
    let runningBalance = 0;
    return ledger.map(entry => {
      runningBalance = Number((runningBalance + (entry.type === 'CREDIT' ? entry.amount : -entry.amount)).toFixed(2));

      const paymentInfo = entry.referenceId ? paymentMap.get(entry.referenceId) : null;
      const returnInfo = entry.referenceId ? returnMap.get(entry.referenceId) : null;

      const returnNumber = returnInfo?.returnNumber || (entry.referenceType === 'RETURN' ? entry.referenceId : null);
      const originalInvoiceNumber = entry.invoice?.invoiceNumber || returnInfo?.procurementOrder?.invoices?.[0]?.invoiceNumber || null;

      return { 
        ...entry, 
        runningBalance,
        paymentNumber: paymentInfo?.paymentNumber || null,
        transactionRef: paymentInfo?.transactionRef || null,
        returnNumber,
        returnItems: returnInfo?.items || [],
        originalInvoiceNumber
      };
    }).reverse();
  }

  /**
   * Money paid to (or refunded by) a vendor.
   *  - against a bill: never more than the bill still owes;
   *  - against a PO: its open bills first, oldest first, and what is left over
   *    becomes an advance kept for that PO;
   *  - neither: on account. syncVendorSettlement uses it on the oldest bills.
   */
  static async recordPayment(vendorId: string, data: {
    amount: number; note: string; accountId: string; type?: string;
    paymentMode?: any; referenceId?: string; vendorInvoiceId?: string; transactionRef?: string;
    idempotencyKey?: string; allowOverpayment?: boolean; date?: string;
  }, actor?: AuditActor) {
    const { note, accountId, paymentMode, vendorInvoiceId, transactionRef, idempotencyKey, allowOverpayment, date } = data;
    const type = data.type === 'ADVANCE' || data.type === 'REFUND' ? data.type : 'PAYMENT';
    const amount = Number(Number(data.amount).toFixed(2));
    if (!Number.isFinite(amount) || amount <= 0) throw new AppError('Payment amount must be greater than zero.', 400);
    const modeMap: Record<string, string> = {
      CASH: 'CASH',
      UPI: 'UPI',
      CARD: 'CARD',
      BANK: 'BANK_TRANSFER',
      BANK_TRANSFER: 'BANK_TRANSFER',
      CHEQUE: 'CHEQUE',
      NEFT: 'NEFT',
      RTGS: 'RTGS',
      IMPS: 'IMPS',
      ONLINE: 'ONLINE'
    };
    const method = modeMap[String(paymentMode || 'CASH').toUpperCase()] || 'CASH';
    // The old Payables screen sent the bill's id as the order's id too.
    const poId = data.referenceId && data.referenceId !== vendorInvoiceId ? data.referenceId : undefined;

    return prisma.$transaction(async (tx) => {
      // Payments to one vendor run one after the other, so the second one sees
      // what the first has settled.
      if (!(await lockVendor(tx, vendorId))) throw new AppError('Vendor not found', 404);
      // The same submission sent again: the payment it already made.
      if (idempotencyKey) {
        const existing = await tx.payment.findUnique({ where: { idempotencyKey } });
        if (existing) return existing;
      }
      await syncVendorSettlement(tx, vendorId);

      const bill = vendorInvoiceId ? await tx.vendorInvoice.findUnique({ where: { id: vendorInvoiceId } }) : null;
      if (vendorInvoiceId && bill?.vendorId !== vendorId) throw new AppError('This bill does not belong to this vendor.', 400);
      const po = poId ? await tx.procurementOrder.findUnique({ where: { id: poId } }) : null;
      if (poId && po?.vendorId !== vendorId) throw new AppError('This purchase order does not belong to this vendor.', 400);
      if (bill && po && bill.poId !== po.id) throw new AppError('This bill does not belong to this purchase order.', 400);
      if (po?.status === 'CANCELLED') throw new AppError('This purchase order is cancelled.', 409);

      let outstanding: number | null = null;
      if (type === 'REFUND') {
        const balance = await vendorLedgerBalance(tx, vendorId);
        if (balance >= 0) throw new Error(`Cannot record refund. Vendor does not have a receivable balance (Current balance: ₹${balance}).`);
        if (amount > -balance + 0.01) throw new Error(`Refund amount of ₹${amount} exceeds the vendor's receivable balance of ₹${(-balance).toFixed(2)}.`);
      } else if (bill) {
        outstanding = await readBillOutstanding(tx, bill);
      } else if (po) {
        const billed = await tx.vendorInvoice.count({ where: { poId: po.id } });
        outstanding = billed ? Math.max(0, po.balance) : Math.max(0, Number((po.totalAmount - (po.paid || 0)).toFixed(2)));
      }
      if (outstanding !== null && !allowOverpayment && amount > outstanding + 0.01) {
        throw new Error(`Payment of ₹${amount} exceeds the outstanding balance of ₹${outstanding.toFixed(2)}. Pass allowOverpayment to record the excess as a vendor advance instead.`);
      }

      const payments: any[] = [];
      const pay = async (part: number, link: { billId?: string; poId?: string; type: string }) => {
        // One place writes the Payment, the account movement and the ledger row.
        const payment = await FinanceService.createPayment({
          tx,
          amount: part,
          type: link.type,
          flow: type === 'REFUND' ? 'IN' : 'OUT',
          status: 'PAID',
          sourceAccount: accountId,
          method,
          sourceModule: 'PROCUREMENT',
          linkedDocType: link.billId ? 'INVOICE' : link.poId ? 'PO' : 'DIRECT',
          linkedDocId: link.billId || link.poId,
          vendorInvoiceId: link.billId,
          allowOverpayment,
          entityType: 'VENDOR',
          entity: vendorId,
          createdBy: actor?.label || actor?.userId || 'PROCUREMENT_MODULE',
          note,
          reference: transactionRef,
          idempotencyKey: idempotencyKey && payments.length ? `${idempotencyKey}:${payments.length + 1}` : idempotencyKey,
          createdAt: date
        });
        payments.push(payment);
      };

      const moneyType = type === 'PAYMENT' ? 'INVOICE_LINKED' : type;
      if (type === 'REFUND') {
        await pay(amount, { type: 'REFUND' });
      } else if (bill) {
        await pay(amount, { billId: bill.id, type: moneyType });
      } else if (po) {
        let left = amount;
        const openBills = await tx.vendorInvoice.findMany({ where: { poId: po.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
        for (const own of openBills) {
          const part = Number(Math.min(left, await readBillOutstanding(tx, own)).toFixed(2));
          if (part <= 0) continue;
          await pay(part, { billId: own.id, type: 'INVOICE_LINKED' });
          left = Number((left - part).toFixed(2));
        }
        if (left > 0 && PO_ADVANCE_STATUSES.includes(po.status)) {
          await pay(left, { poId: po.id, type: 'ADVANCE' });
          const now = await tx.procurementOrder.findUniqueOrThrow({ where: { id: po.id } });
          const paid = Number(((now.paid || 0) + left).toFixed(2));
          await tx.procurementOrder.update({
            where: { id: po.id },
            data: { advancePaid: { increment: left }, advanceApplied: { increment: left }, paid, balance: Math.max(0, Number((po.totalAmount - paid).toFixed(2))) }
          });
        } else if (left > 0) {
          // Nothing more will be billed on this order. Old orders without a
          // bill keep their own paid figure.
          await pay(left, { poId: openBills.length ? undefined : po.id, type: moneyType });
          if (!openBills.length) {
            const paid = Number(Math.min(po.totalAmount, (po.paid || 0) + left).toFixed(2));
            const balance = Math.max(0, Number((po.totalAmount - paid).toFixed(2)));
            await tx.procurementOrder.update({ where: { id: po.id }, data: { paid, balance, status: balance <= 0.01 && po.status === 'RECEIVED' ? 'CLOSED' : po.status } });
          }
        }
      } else {
        await pay(amount, { type: moneyType });
      }

      await syncVendorSettlement(tx, vendorId);
      await writeAuditLog(tx, {
        module: 'VENDOR_PAYMENT',
        action: type === 'REFUND' ? 'REFUND_RECORDED' : 'PAYMENT_RECORDED',
        recordId: payments[0].id,
        newValue: { vendorId, amount, billId: bill?.id || null, poId: po?.id || null, accountId, payments: payments.map(p => ({ id: p.id, number: p.paymentNumber, amount: p.paidAmount, billId: p.vendorInvoiceId })) },
        actor
      });
      return payments.length > 1 ? { ...payments[0], splitPayments: payments } : payments[0];
    }, { maxWait: 10000, timeout: 30000 });
  }

  /** See syncVendorSettlement: bills, POs and the ledger always agree after it. */
  static async settleVendorOrders(vendorId: string, txParam?: any) {
    const run = async (tx: any) => {
      await lockVendor(tx, vendorId);
      await syncVendorSettlement(tx, vendorId);
    };
    return txParam ? run(txParam) : prisma.$transaction(run, { maxWait: 10000, timeout: 30000 });
  }

  /** A manual correction of what we owe (CREDIT: more, DEBIT: less). */
  static async recordAdjustment(vendorId: string, amount: number, type: 'CREDIT' | 'DEBIT', note: string, actor?: AuditActor) {
    const value = Number(Number(amount).toFixed(2));
    if (!Number.isFinite(value) || value <= 0) throw new AppError('Adjustment amount must be greater than zero.', 400);
    if (type !== 'CREDIT' && type !== 'DEBIT') throw new AppError('Adjustment type must be CREDIT or DEBIT.', 400);
    const reason = typeof note === 'string' ? note.trim() : '';
    if (reason.length < 3) throw new AppError('An adjustment reason (at least 3 characters) is required.', 400);
    return prisma.$transaction(async (tx) => {
      if (!(await lockVendor(tx, vendorId))) throw new AppError('Vendor not found', 404);
      const row = await postVendorLedger(tx, { vendorId, type, amount: value, referenceType: 'ADJUSTMENT', note: reason });
      await syncVendorSettlement(tx, vendorId);
      await writeAuditLog(tx, { module: 'VENDOR_LEDGER', action: 'ADJUSTED', recordId: row.id, newValue: { vendorId, type, amount: value, reason, balanceAfter: row.balanceAfterTransaction }, actor });
      return row;
    }, { maxWait: 10000, timeout: 30000 });
  }

  static async getVendorAging(vendorId: string) {
    const ledger = await prisma.vendorLedger.findMany({
      where: { vendorId },
      orderBy: { createdAt: 'asc' }
    });

    if (!ledger || ledger.length === 0) {
      return { current: 0, thirtySixty: 0, sixtyNinety: 0, overNinety: 0 };
    }

    let totalDebits = ledger.filter(e => e.type === 'DEBIT').reduce((s, e) => s + (e.amount || 0), 0);
    const credits = ledger.filter(e => e.type === 'CREDIT');

    const buckets = {
      current: 0, // 0-30 days
      thirtySixty: 0, // 31-60 days
      sixtyNinety: 0, // 61-90 days
      overNinety: 0 // 90+ days
    };

    const now = new Date();

    for (const credit of credits) {
      let remainingCredit = credit.amount;
      
      // Settle against debits (FIFO)
      const settlement = Math.min(remainingCredit, totalDebits);
      remainingCredit -= settlement;
      totalDebits -= settlement;

      if (remainingCredit > 0) {
        const createdAt = credit.createdAt || new Date();
        const ageInDays = Math.floor((now.getTime() - new Date(createdAt).getTime()) / (1000 * 60 * 60 * 24));
        
        if (ageInDays <= 30) buckets.current += remainingCredit;
        else if (ageInDays <= 60) buckets.thirtySixty += remainingCredit;
        else if (ageInDays <= 90) buckets.sixtyNinety += remainingCredit;
        else buckets.overNinety += remainingCredit;
      }
    }

    return buckets;
  }

  static async getNextPaymentNumber(dateStr?: string) {
    // Build the day boundaries from local calendar components (not toISOString(),
    // which renders in UTC and silently shifts the date by a day whenever the
    // server's local timezone has a non-zero UTC offset — e.g. IST). The ID should
    // reflect the actual transaction date the user selected, not a UTC-shifted one.
    const target = dateStr ? new Date(dateStr) : new Date();
    const startOfDay = new Date(target.getFullYear(), target.getMonth(), target.getDate(), 0, 0, 0, 0);
    const endOfDay = new Date(target.getFullYear(), target.getMonth(), target.getDate(), 23, 59, 59, 999);

    // Find all payments created on that date for vendors
    const count = await prisma.payment.count({
      where: {
        createdAt: { gte: startOfDay, lte: endOfDay },
        entityType: 'VENDOR'
      }
    });

    const yyyymmdd = `${target.getFullYear()}${String(target.getMonth() + 1).padStart(2, '0')}${String(target.getDate()).padStart(2, '0')}`;
    const nextSeq = String(count + 1).padStart(4, '0');
    return { nextPaymentNumber: `VPAY-${yyyymmdd}-${nextSeq}` };
  }

    private static async nextPOSequence(tx: any, year: number): Promise<number> {
    const key = `PO_${year}`;
    const existingSeq = await tx.numberSequence.findUnique({ where: { key } });
    if (!existingSeq) {
      const existingPOs = await tx.procurementOrder.findMany({
        where: { poNumber: { startsWith: `PO-${year}-` } },
        select: { poNumber: true }
      });
      let maxNum = 0;
      for (const po of existingPOs) {
        if (po.poNumber) {
          const parts = po.poNumber.split('-');
          const num = parseInt(parts[parts.length - 1], 10);
          if (!isNaN(num) && num > maxNum) {
            maxNum = num;
          }
        }
      }
      const created = await tx.numberSequence.upsert({
        where: { key },
        create: { key, value: maxNum + 1 },
        update: { value: { increment: 1 } }
      });
      return created.value;
    }

    const seq = await tx.numberSequence.update({
      where: { key },
      data: { value: { increment: 1 } }
    });
    return seq.value;
  }

  static async generatePONumber(tx?: any): Promise<string> {
    const year = new Date().getFullYear();
    const run = async (t: any) => {
      for (let attempt = 0; attempt < 10; attempt++) {
        const seq = await ProcurementService.nextPOSequence(t, year);
        // 3-digit padding matches the existing PO-YYYY-NNN convention already
        // established by every real persisted PO (PO-2026-010, -011, ...) —
        // grows past 3 digits naturally once a year's sequence exceeds 999.
        const candidate = `PO-${year}-${seq.toString().padStart(3, '0')}`;
        const collision = await t.procurementOrder.findUnique({ where: { poNumber: candidate } });
        if (!collision) {
          return candidate;
        }
      }
      const fallbackSeq = await ProcurementService.nextPOSequence(t, year);
      return `PO-${year}-${fallbackSeq.toString().padStart(3, '0')}`;
    };
    return tx ? run(tx) : prisma.$transaction(run);
  }

  // Read-only preview only — does NOT reserve or consume a number (no write).
  // The frontend must not treat this as final; only the number returned by
  // an actual createPurchaseOrder() call (via generatePONumber, above) is
  // authoritative.
  static async getNextPONumber(): Promise<{ nextPONumber: string }> {
    const year = new Date().getFullYear();
    const key = `PO_${year}`;
    const existingSeq = await prisma.numberSequence.findUnique({ where: { key } });
    let nextVal = 1;
    if (existingSeq) {
      nextVal = existingSeq.value + 1;
    } else {
      const existingPOs = await prisma.procurementOrder.findMany({
        where: { poNumber: { startsWith: `PO-${year}-` } },
        select: { poNumber: true }
      });
      let maxNum = 0;
      for (const po of existingPOs) {
        if (po.poNumber) {
          const parts = po.poNumber.split('-');
          const num = parseInt(parts[parts.length - 1], 10);
          if (!isNaN(num) && num > maxNum) {
            maxNum = num;
          }
        }
      }
      nextVal = maxNum + 1;
    }
    return { nextPONumber: `PO-${year}-${nextVal.toString().padStart(3, '0')}` };
  }

  private static async generateOpeningBalanceNumber(tx: any): Promise<string> {
    const obCount = await tx.vendorLedger.count({
      where: { referenceType: 'OPENING_BALANCE' }
    });
    return `OB-${String(obCount + 1).padStart(4, '0')}`;
  }
}
