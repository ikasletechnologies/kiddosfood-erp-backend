import prisma from '../../lib/prisma';
import { Prisma } from '@prisma/client';

const UNPAID = { paymentStatus: { in: ['UNPAID', 'PARTIAL'] }, status: { not: 'CANCELLED' } } satisfies Prisma.OrderWhereInput;
const payment = { select: { id: true, paidAmount: true, status: true, isCancelled: true, flow: true, _count: { select: { allocations: true } } } } satisfies Prisma.PaymentFindManyArgs;
const dueSelect = {
  totalAmount: true,
  payments: payment,
  invoice: { select: { payments: payment, allocations: { select: { amount: true, payment: { select: { status: true, isCancelled: true } } } } } },
} satisfies Prisma.OrderSelect;
const posted = (p: { status: string; isCancelled: boolean }) => !p.isCancelled && (p.status === 'PAID' || p.status === 'SUCCESS');

/** What is still owed on a bill: its total less receipts, return credits and shares of multi-bill receipts. */
function dueOf(order: Prisma.OrderGetPayload<{ select: typeof dueSelect }>): number {
  const direct = new Map([...order.payments, ...(order.invoice?.payments || [])].map(p => [p.id, p]));
  let paid = 0;
  for (const p of direct.values()) if (posted(p) && p.flow !== 'OUT' && !p._count.allocations) paid += p.paidAmount;
  for (const a of order.invoice?.allocations || []) if (posted(a.payment)) paid += a.amount;
  return Math.max(0, order.totalAmount - paid);
}

export class DashboardCollectionsService {
  static async getCollectionsStats(franchiseId?: string, startDate?: string, endDate?: string) {
    const today = startDate ? new Date(startDate) : new Date();
    if (!startDate) today.setHours(0, 0, 0, 0);

    const periodEnd = endDate ? new Date(endDate) : new Date();
    if (startDate && !endDate) periodEnd.setHours(23, 59, 59, 999);

    const orderWhere: Prisma.OrderWhereInput = franchiseId ? { franchiseId } : {};
    const returnWhere: Prisma.ReturnOrderWhereInput = franchiseId ? { franchiseId } : {};
    const customerWhere: Prisma.CustomerWhereInput = franchiseId ? { franchiseId } : {};

    // Previously this fetched dealers, then per-dealer ran a customer lookup
    // + unpaid-orders fetch + last-payment fetch (3 queries × every dealer) —
    // unbounded and grows linearly with the dealer network. Batched below:
    // one customer fetch, then match dealers to customers in memory, then
    // one order fetch and one payment fetch across every matched customer.
    const [paymentsToday, returnsToday, pendingOrders, unpaidFranchiseOrders, dealers, customers] = await Promise.all([
      // Real receipts from customers, dealers and branches. Return credits are
      // SUCCESS payments and move no money.
      prisma.payment.aggregate({
        where: {
          status: 'PAID',
          isCancelled: false,
          flow: 'IN',
          type: { not: 'INTERNAL_TRANSFER' },
          createdAt: { gte: today, lte: periodEnd },
          AND: [
            { OR: [{ entityType: null }, { entityType: { not: 'VENDOR' } }] },
            ...(franchiseId ? [{ OR: [{ account: { franchiseId } }, { accountId: null, order: { franchiseId } }] }] : []),
          ],
        },
        _sum: { paidAmount: true }
      }),
      prisma.returnOrder.aggregate({
        where: {
          createdAt: { gte: today, lte: periodEnd },
          ...returnWhere
        },
        _sum: { refundAmount: true }
      }),
      prisma.order.findMany({ where: { ...orderWhere, ...UNPAID }, select: { ...dueSelect, sourceQuotationId: true, partyType: true } }),
      // What branches owe HQ: no receivable of a branch.
      franchiseId ? [] : prisma.franchiseOrder.findMany({
        where: { paymentStatus: { in: ['UNPAID', 'PARTIAL'] }, status: { not: 'CANCELLED' } },
        select: { id: true, orderNumber: true, totalAmount: true }
      }),
      prisma.dealer.findMany({
        where: franchiseId ? { franchiseId } : {},
        orderBy: { name: 'asc' }
      }),
      prisma.customer.findMany({
        where: customerWhere,
        select: { id: true, name: true, phone: true }
      }),
    ]);

    // Same match rule as before (phone match, else case-insensitive name
    // match), just resolved in memory against one customer fetch instead of
    // a findFirst query per dealer.
    const dealerToCustomerId = new Map<string, string>();
    for (const dealer of dealers) {
      const match = customers.find(c =>
        (dealer.phone && c.phone === dealer.phone) ||
        c.name?.toLowerCase() === dealer.name?.toLowerCase()
      );
      if (match) dealerToCustomerId.set(dealer.id, match.id);
    }
    const matchedCustomerIds = Array.from(new Set(dealerToCustomerId.values()));

    const [unpaidOrders, recentPayments] = matchedCustomerIds.length
      ? await Promise.all([
          prisma.order.findMany({
            where: { ...orderWhere, customerId: { in: matchedCustomerIds }, ...UNPAID },
            orderBy: { createdAt: 'asc' },
            select: { ...dueSelect, customerId: true, createdAt: true }
          }),
          prisma.payment.findMany({
            where: { status: { in: ['PAID', 'SUCCESS'] }, isCancelled: false, flow: 'IN', order: { ...orderWhere, customerId: { in: matchedCustomerIds } } },
            orderBy: { createdAt: 'desc' },
            select: { createdAt: true, order: { select: { customerId: true } } }
          }),
        ])
      : [[], []];

    const unpaidByCustomer = new Map<string, typeof unpaidOrders>();
    for (const o of unpaidOrders) {
      if (!o.customerId) continue;
      const list = unpaidByCustomer.get(o.customerId);
      if (list) list.push(o); else unpaidByCustomer.set(o.customerId, [o]);
    }

    // recentPayments is ordered desc, so the first one seen per customer is
    // their most recent — same result as the old per-customer findFirst.
    const lastPaymentByCustomer = new Map<string, Date>();
    for (const p of recentPayments) {
      const cid = p.order?.customerId;
      if (cid && !lastPaymentByCustomer.has(cid)) lastPaymentByCustomer.set(cid, p.createdAt);
    }

    const dealerOutstandingList = dealers.map((dealer) => {
      const customerId = dealerToCustomerId.get(dealer.id);
      if (!customerId) {
        return { dealer: dealer.name, due: 0, lastPayment: 'N/A', status: 'GREEN', priority: 'LOW' };
      }

      const unpaid = unpaidByCustomer.get(customerId) || [];
      const totalDue = unpaid.reduce((sum, order) => sum + dueOf(order), 0);
      const lastPaymentAt = lastPaymentByCustomer.get(customerId);

      let status = 'GREEN';
      let priority = 'LOW';
      let agingDays = 0;

      if (unpaid.length > 0) {
        const oldestOrderDate = new Date(unpaid[0].createdAt);
        const diffTime = Math.abs(Date.now() - oldestOrderDate.getTime());
        agingDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

        if (agingDays > 15) {
          status = 'RED';
          priority = 'HIGH';
        } else if (agingDays > 7) {
          status = 'YELLOW';
          priority = 'MEDIUM';
        }
      }

      return {
        dealer: dealer.name,
        due: totalDue,
        lastPayment: lastPaymentAt ? lastPaymentAt.toLocaleDateString() : 'No Payments',
        status,
        priority,
        agingDays
      };
    });

    // A billed franchise order is already in the unpaid bills above.
    const billed = new Set((await prisma.order.findMany({
      where: { sourceQuotationId: { in: unpaidFranchiseOrders.map(o => o.id) }, status: { not: 'CANCELLED' }, invoice: { status: { not: 'CANCELLED' } } },
      select: { sourceQuotationId: true }
    })).map(o => o.sourceQuotationId));
    const notBilled = unpaidFranchiseOrders.filter(o => !billed.has(o.id));
    const paidOnOrders = notBilled.length ? await prisma.payment.aggregate({
      where: { linkedDocId: { in: notBilled.flatMap(o => [o.id, o.orderNumber]) }, status: 'SUCCESS', isCancelled: false },
      _sum: { paidAmount: true }
    }) : null;
    const branchBillsDue = pendingOrders.filter(o => o.partyType === 'FRANCHISE').reduce((sum, o) => sum + dueOf(o), 0);
    const notBilledDue = Math.max(0, notBilled.reduce((sum, o) => sum + o.totalAmount, 0) - (paidOnOrders?._sum.paidAmount || 0));
    const franchisePendingAmount = notBilledDue + branchBillsDue;
    const totalDealerOutstanding = dealerOutstandingList.reduce((sum, d) => sum + d.due, 0) + franchisePendingAmount;
    const overdueDealersCount = dealerOutstandingList.filter(d => d.due > 0 && d.status !== 'GREEN').length;

    return {
      todayCollection: paymentsToday._sum.paidAmount || 0,
      salesReturnsToday: returnsToday._sum.refundAmount || 0,
      pendingCollections: Math.round((pendingOrders.reduce((sum, o) => sum + dueOf(o), 0) + notBilledDue) * 100) / 100,
      totalDealerOutstanding,
      overdueDealersCount,
      dealerOutstanding: dealerOutstandingList.slice(0, 10) // Limit dashboard view
    };
  }
}
