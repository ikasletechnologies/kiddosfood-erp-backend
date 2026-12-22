import prisma from '../../lib/prisma';
import { isInterState as computeIsInterState, resolvePlaceOfSupply, resolveSellerState } from '../../utils/gst-tax.util';
import { ActingUser, assertCanActOnFranchise } from '../../utils/ownership.util';

interface GSTBreakdown {
  subtotal: number;
  gstRate: number;
  cgst: number;
  sgst: number;
  igst: number;
  total: number;
  isInterState: boolean;
}

// Still takes an explicit isInterState boolean (this file's call sites deal
// in franchise-to-franchise internal invoices, not a buyer/seller pair) —
// generateFranchiseInvoice below now derives that boolean from real
// franchise locations via the canonical util's isInterState() rather than
// trusting the caller's query-param boolean blindly.
export function calculateGST(subtotal: number, gstRate: number, isInterState = false): GSTBreakdown {
  const gstAmount = Number(((subtotal * gstRate) / 100).toFixed(2));
  const half = Number((gstAmount / 2).toFixed(2));

  return {
    subtotal: Number(subtotal.toFixed(2)),
    gstRate,
    cgst: isInterState ? 0 : half,
    sgst: isInterState ? 0 : half,
    igst: isInterState ? gstAmount : 0,
    total: Number((subtotal + gstAmount).toFixed(2)),
    isInterState,
  };
}

// Generate a GST-compliant invoice for a FranchiseOrder
export class GSTInvoiceService {
  static async generateFranchiseInvoice(franchiseOrderId: string, isInterState: boolean, user: ActingUser) {
    const order = await prisma.franchiseOrder.findUnique({
      where: { id: franchiseOrderId },
      include: {
        items: { include: { product: true } },
        franchise: true,
      },
    });

    if (!order) throw new Error('Franchise order not found');
    // Same rule as the order itself: a franchise sees only its own orders.
    await assertCanActOnFranchise(user, order.franchiseId, 'franchise order');
    if (order.status === 'CANCELLED') throw new Error('Cannot generate invoice for a cancelled franchise order');

    // HQ is the seller on every franchise-order invoice; the destination
    // franchise is the buyer. Derive inter-state from the place of supply
    // when both states are known, falling back to the caller-supplied query param
    // only when HQ's own location isn't configured yet.
    const hqLocation = await resolveSellerState(null);
    // Once HQ has billed the order, that tax invoice is the document: its
    // number, date, lines and total. A second, made-up number for the same
    // supply would not match HQ's books or GST returns.
    const billed = await prisma.order.findFirst({
      where: {
        sourceQuotationId: order.id,
        partyType: 'FRANCHISE',
        status: { not: 'CANCELLED' },
        invoice: { status: { not: 'CANCELLED' } },
      },
      orderBy: { createdAt: 'desc' },
      include: { invoice: true, orderItems: { include: { product: true } } },
    });

    const buyerState = await resolvePlaceOfSupply(prisma, billed?.stateOfSupply, { partyType: 'FRANCHISE', partyId: order.franchiseId });
    const resolvedInterState = (hqLocation && buyerState)
      ? computeIsInterState(buyerState, hqLocation)
      : isInterState;

    const lineItems = billed ? billed.orderItems.map(item => {
      const taxable = item.quantity * item.price * (1 - item.discountPct / 100);
      const tax = item.taxAmount ?? 0;
      // The rate the saved tax was charged at, not today's product master.
      const gstRate = item.taxAmount != null && taxable > 0 ? Math.round((tax / taxable) * 10000) / 100 : item.product.taxPercent ?? 0;
      const half = Number((tax / 2).toFixed(2));
      return {
        productName: item.product.name,
        sku: item.product.sku,
        hsnCode: item.product.hsnCode ?? 'N/A',
        quantity: item.quantity,
        unit: item.unit,
        unitPrice: Number(item.price.toFixed(2)),
        discountPct: item.discountPct,
        subtotal: Number(taxable.toFixed(2)),
        gstRate,
        cgst: resolvedInterState ? 0 : half,
        sgst: resolvedInterState ? 0 : Number((tax - half).toFixed(2)),
        igst: resolvedInterState ? Number(tax.toFixed(2)) : 0,
        total: Number((taxable + tax).toFixed(2)),
      };
    }) : order.items.map(item => {
      const gst = calculateGST(item.totalAmount, item.product.taxPercent ?? 5, resolvedInterState);
      return {
        productName: item.product.name,
        sku: item.product.sku,
        hsnCode: item.product.hsnCode ?? 'N/A',
        quantity: item.quantity,
        unit: 'NONE',
        unitPrice: Number(item.unitPrice.toFixed(2)),
        discountPct: 0,
        subtotal: Number(item.totalAmount.toFixed(2)),
        gstRate: item.product.taxPercent ?? 5,
        cgst: gst.cgst,
        sgst: gst.sgst,
        igst: gst.igst,
        total: gst.total,
      };
    });

    const subtotal   = Number(lineItems.reduce((s, l) => s + l.subtotal, 0).toFixed(2));
    const totalCGST  = Number(lineItems.reduce((s, l) => s + l.cgst, 0).toFixed(2));
    const totalSGST  = Number(lineItems.reduce((s, l) => s + l.sgst, 0).toFixed(2));
    const totalIGST  = Number(lineItems.reduce((s, l) => s + l.igst, 0).toFixed(2));
    const linesTotal = Number((subtotal + totalCGST + totalSGST + totalIGST).toFixed(2));
    const grandTotal = billed ? billed.invoice!.finalAmount : linesTotal;

    return {
      billed: Boolean(billed),
      // Null until HQ bills the order; the screen then shows it as an order.
      invoiceNumber: billed?.invoiceNum ?? null,
      orderNumber: order.orderNumber,
      franchise: order.franchise.name,
      franchiseLocation: order.franchise.location,
      stateOfSupply: billed?.stateOfSupply ?? null,
      isInterState: resolvedInterState,
      issuedAt: (billed?.invoice?.createdAt ?? order.createdAt).toISOString(),
      lineItems,
      subtotal,
      cgst: totalCGST,
      sgst: totalSGST,
      igst: totalIGST,
      grandTotal,
      paymentType: order.paymentType,
      paymentStatus: order.paymentStatus,
    };
  }

  // ─── Vendor Ledger Balance ─────────────────────────────────────────────────
  static async getVendorBalance(vendorId: string) {
    const result = await prisma.vendorLedger.groupBy({
      by: ['type'],
      where: { vendorId },
      _sum: { amount: true },
    });

    const credit = result.find(r => r.type === 'CREDIT')?._sum.amount ?? 0;
    const debit  = result.find(r => r.type === 'DEBIT')?._sum.amount ?? 0;
    const balance = Number((credit - debit).toFixed(2)); // positive = vendor owes us; negative = we owe vendor

    const entries = await prisma.vendorLedger.findMany({
      where: { vendorId },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });

    return { vendorId, credit, debit, balance, entries };
  }
}
