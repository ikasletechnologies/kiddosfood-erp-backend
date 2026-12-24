import type { OnlinePayment } from '@prisma/client';
import prisma from '../../lib/prisma';
import { AppError } from '../../middleware/error.middleware';
import { writeAuditLog } from '../../lib/audit-log';
import { isSuperAdmin } from '../../utils/ownership.util';
import { FranchiseService } from '../franchise/franchise.service';
import { FranchiseOrderService } from '../franchise/franchise-order.service';
import { announceFranchisePayment } from '../franchise/franchise-payment-notice';
import { FinanceService } from '../finance/finance.service';
import { operationAccount, VERIFIED_ONLINE } from '../finance/operation-accounts';
import { POSService, QuoteResult } from '../pos/pos.service';
import { keysOf } from './branch-razorpay';
import { modeOf, razorpay, RzpPayment, validCheckoutSignature } from './razorpay.client';

type User = { userId: string; role: string; franchiseId?: string | null; fullName?: string; email?: string };
type Purpose = 'FRANCHISE_ORDER' | 'FRANCHISE_DUE' | 'COUNTER_BILL' | 'INVOICE';

const rupees = (paise: number) => paise / 100;
const toPaise = (amount: number) => Math.round(amount * 100);
const nameOf = (user: User) => user.fullName || user.email || 'User';
const messageOf = (e: any) => String(e?.message || 'Unknown problem').slice(0, 400);

/** What the browser may know about a payment. */
const view = (row: OnlinePayment) => ({
  id: row.id, purpose: row.purpose, status: row.status, mode: row.mode, amount: rupees(row.amountPaise), description: row.description,
  paymentLinkUrl: row.paymentLinkUrl, razorpayPaymentId: row.razorpayPaymentId, fee: row.feePaise == null ? null : rupees(row.feePaise),
  problem: row.problem, resultId: row.resultId, resultNumber: row.resultNumber, createdBy: row.createdBy, createdAt: row.createdAt, paidAt: row.paidAt, collectorId: row.collectorId,
});

async function hqId() {
  const hq = await FranchiseService.getHqFranchiseOrNull();
  if (!hq) throw new AppError('HQ is not set up.', 409);
  return hq.id;
}
/** Who sells, and so whose Razorpay takes the customer's money: HQ, or the branch's own. */
async function sellerOf(user: User) {
  const hq = await hqId();
  const seller = isSuperAdmin(user) ? hq : user.franchiseId;
  if (!seller) throw new AppError('franchiseId required', 400);
  return { hq, seller, collectorId: seller === hq ? null : seller };
}
async function activeKeys(collectorId: string | null) {
  const keys = await keysOf(collectorId, true);
  if (!keys) throw new AppError(collectorId ? 'Connect this branch\'s own Razorpay first (Accounts > Cash & Online).' : 'Online payment is not set up yet. Add the Razorpay keys on the server.', 503);
  return keys;
}
/** The keys a payment was started with; a payment made with test keys is never read with live ones. */
async function keysFor(row: OnlinePayment) {
  const keys = await keysOf(row.collectorId);
  return keys && modeOf(keys) === row.mode ? keys : null;
}

export class OnlinePaymentService {
  /** HQ's Razorpay (a branch pays HQ with it), or the one that takes money from this user's customers. */
  static async config(user: User, ownCustomers = false) {
    const collectorId = ownCustomers ? (await sellerOf(user)).collectorId : null;
    const keys = await keysOf(collectorId, true);
    return { enabled: !!keys, mode: keys ? modeOf(keys) : null, webhook: !!keys?.webhookSecret, branch: !!collectorId };
  }

  /** Works out the amount on the server and opens a Razorpay payment for it. */
  static async start(user: User, input: { purpose?: unknown; order?: any; orderId?: unknown; bill?: any; invoiceId?: unknown; amount?: unknown; asLink?: unknown }) {
    const purpose = input.purpose as Purpose;
    let amount: number, franchiseId: string | null = null, collectorId: string | null = null, targetId: string | null = null, payload: any = null, description: string;
    let customer: { name?: string; contact?: string; email?: string } | undefined;

    if (purpose === 'FRANCHISE_ORDER') {
      const o = input.order || {};
      franchiseId = isSuperAdmin(user) ? o.franchiseId : user.franchiseId || null;
      if (!franchiseId) throw new AppError('franchiseId required', 400);
      if (!Array.isArray(o.items) || !o.items.length || o.items.some((i: any) => typeof i?.productId !== 'string' || !(Number(i.quantity) > 0))) {
        throw new AppError('Every item needs a product and a quantity greater than zero.', 400);
      }
      payload = {
        franchiseId, orderType: o.orderType, paymentType: 'ADVANCE', expectedDispatchDate: o.expectedDispatchDate, priority: o.priority, notes: o.notes,
        items: o.items.map((i: any) => ({ productId: i.productId, quantity: Number(i.quantity) })),
      };
      amount = await FranchiseOrderService.quoteOrder(payload);
      description = 'New order to HQ';
    } else if (purpose === 'FRANCHISE_DUE') {
      const order: any = await FranchiseOrderService.getOrderById(String(input.orderId || ''));
      if (!order || (!isSuperAdmin(user) && order.franchiseId !== user.franchiseId)) throw new AppError('Order not found', 404);
      if (order.status === 'CANCELLED') throw new AppError('A cancelled order cannot be paid.', 409);
      amount = Number(order.balanceDue);
      franchiseId = order.franchiseId; targetId = order.id;
      description = `Order ${order.orderNumber}`;
    } else if (purpose === 'COUNTER_BILL') {
      const sale = await sellerOf(user);
      franchiseId = sale.seller; collectorId = sale.collectorId;
      await activeKeys(collectorId);
      payload = { ...(input.bill || {}), franchiseId, paymentMode: 'ONLINE', accountId: undefined, creditSale: false, paidAmount: Number.MAX_SAFE_INTEGER };
      amount = await this.quoteBill(payload);
      description = 'Counter bill';
    } else if (purpose === 'INVOICE') {
      const { hq, seller, collectorId: takes } = await sellerOf(user);
      const invoice = await prisma.invoice.findUnique({ where: { id: String(input.invoiceId || '') }, include: { order: { include: { customer: true } } } });
      if (!invoice || (invoice.order.franchiseId || hq) !== seller) throw new AppError('Invoice not found.', 404);
      if (invoice.status === 'CANCELLED') throw new AppError('This invoice is cancelled.', 409);
      const due = Number((invoice.finalAmount - await FinanceService.getInvoicePaidAmount(prisma, invoice.id)).toFixed(2));
      amount = input.amount === undefined || input.amount === null || input.amount === '' ? due : Number(input.amount);
      if (!(amount > 0) || amount > due + 0.009) throw new AppError(due > 0.009 ? `Enter an amount up to ₹${due}.` : 'This invoice is already paid.', 400);
      franchiseId = seller; collectorId = takes; targetId = invoice.id;
      description = `Invoice ${invoice.order.invoiceNum}`;
      const buyer = invoice.order.customer;
      if (buyer) customer = { name: buyer.name, contact: buyer.phone || undefined, email: buyer.email || undefined };
    } else {
      throw new AppError('Unknown online payment.', 400);
    }

    const keys = await activeKeys(collectorId);
    const amountPaise = toPaise(amount);
    if (!(amountPaise >= 100)) throw new AppError('Online payment needs at least ₹1.', 400);
    const row = await prisma.onlinePayment.create({
      data: { purpose, mode: modeOf(keys), amountPaise, franchiseId, collectorId, targetId, payload: payload ? JSON.parse(JSON.stringify(payload)) : undefined, description, createdById: user.userId, createdBy: nameOf(user) },
    });
    try {
      if (input.asLink === true && purpose === 'INVOICE') {
        const link = await razorpay(keys).createLink({ amount: amountPaise, description, referenceId: row.id, customer });
        const saved = await prisma.onlinePayment.update({ where: { id: row.id }, data: { paymentLinkId: link.id, paymentLinkUrl: link.short_url } });
        return view(saved);
      }
      const order = await razorpay(keys).createOrder({ amount: amountPaise, receipt: row.id, notes: { source: 'ERP', purpose } });
      const saved = await prisma.onlinePayment.update({ where: { id: row.id }, data: { razorpayOrderId: order.id } });
      return { ...view(saved), keyId: keys.keyId, razorpayOrderId: order.id, amountPaise };
    } catch (error) {
      await prisma.onlinePayment.update({ where: { id: row.id }, data: { status: 'CLOSED', problem: messageOf(error) } });
      throw error;
    }
  }

  private static async quoteBill(bill: any): Promise<number> {
    if (!Array.isArray(bill.items) || !bill.items.length) throw new AppError('Add at least one item.', 400);
    try {
      await POSService.checkout(bill, { quoteOnly: true });
    } catch (error) {
      if (error instanceof QuoteResult) return error.total;
      throw new AppError(messageOf(error), (error as any).statusCode || 400);
    }
    throw new Error('Could not work out the bill total.');
  }

  private static async owned(user: User, id: string) {
    const row = await prisma.onlinePayment.findUnique({ where: { id } });
    if (!row || (!isSuperAdmin(user) && row.franchiseId !== user.franchiseId)) throw new AppError('Online payment not found.', 404);
    return row;
  }

  /** The browser's word that a payment went through, checked by signature and then with Razorpay itself. */
  static async confirm(user: User, id: string, input: { razorpayPaymentId?: unknown; razorpaySignature?: unknown }) {
    const row = await this.owned(user, id);
    const paymentId = typeof input.razorpayPaymentId === 'string' ? input.razorpayPaymentId : '';
    const keys = await keysFor(row);
    if (!keys || !row.razorpayOrderId || !paymentId || !validCheckoutSignature(keys, row.razorpayOrderId, paymentId, input.razorpaySignature)) {
      throw new AppError('Payment could not be verified.', 400);
    }
    return view(await this.accept(row, paymentId));
  }

  /** Asks Razorpay whether a waiting payment was paid (closed browser, missed webhook). */
  static async refresh(user: User, id: string) {
    return view(await this.check(await this.owned(user, id)));
  }

  static async check(row: OnlinePayment): Promise<OnlinePayment> {
    if (row.status === 'PAID') return this.post(row.id);
    const keys = await keysFor(row);
    if (row.status !== 'CREATED' || !keys) return row;
    if (row.paymentLinkId) {
      const link = await razorpay(keys).link(row.paymentLinkId);
      const paid = link.payments.find(p => p.status === 'captured' || p.status === 'authorized');
      if (paid) return this.accept(row, paid.payment_id, true);
      if (link.status === 'cancelled' || link.status === 'expired') return prisma.onlinePayment.update({ where: { id: row.id }, data: { status: 'CLOSED' } });
      return row;
    }
    if (!row.razorpayOrderId) return row;
    const paid = (await razorpay(keys).orderPayments(row.razorpayOrderId)).find(p => p.status === 'captured' || p.status === 'authorized');
    return paid ? this.accept(row, paid.id) : row;
  }

  /** From the webhook of one Razorpay account. Payments the ERP did not start with it (the website's) are ignored. */
  static async fromWebhook(event: any, collectorId: string | null = null): Promise<boolean> {
    const payment = event?.payload?.payment?.entity;
    const linkId = event?.payload?.payment_link?.entity?.id;
    if (!payment?.id || !['payment.captured', 'order.paid', 'payment_link.paid'].includes(event?.event)) return false;
    const row = linkId ? await prisma.onlinePayment.findUnique({ where: { paymentLinkId: linkId } })
      : payment.order_id ? await prisma.onlinePayment.findUnique({ where: { razorpayOrderId: payment.order_id } }) : null;
    if (!row || row.collectorId !== collectorId || !(await keysFor(row))) return false;
    await this.accept(row, payment.id, !!linkId);
    return true;
  }

  /** Marks the money as received once Razorpay itself confirms it, then books it. */
  private static async accept(row: OnlinePayment, paymentId: string, viaLink = false): Promise<OnlinePayment> {
    if (row.status === 'POSTED' || row.status === 'REFUNDED') return row;
    const keys = await keysFor(row);
    if (!keys) throw new AppError('This payment was started with other Razorpay keys.', 409);
    let payment: RzpPayment = await razorpay(keys).payment(paymentId);
    if (viaLink) {
      const link = await razorpay(keys).link(row.paymentLinkId!);
      if (!link.payments.some(p => p.payment_id === payment.id)) throw new AppError('Payment does not belong to this link.', 400);
    } else if (payment.order_id !== row.razorpayOrderId) {
      throw new AppError('Payment does not belong to this order.', 400);
    }
    if (payment.amount !== row.amountPaise || payment.currency !== 'INR') throw new AppError('The paid amount does not match.', 409);
    if (payment.status === 'authorized') payment = await razorpay(keys).capture(payment.id, row.amountPaise);
    if (payment.status !== 'captured') throw new AppError(`The payment is ${payment.status}, not completed.`, 409);
    await prisma.onlinePayment.updateMany({
      where: { id: row.id, status: { in: ['CREATED', 'CLOSED'] } },
      data: { status: 'PAID', razorpayPaymentId: payment.id, feePaise: payment.fee ?? null, paidAt: new Date(), problem: null },
    });
    return this.post(row.id);
  }

  /**
   * Makes the order, bill or receipt for money already taken. Safe to repeat.
   * If the books refuse it (stock sold out meanwhile, order cancelled), the
   * reason is kept and HQ can try again or refund: the money is never lost sight of.
   */
  static async post(id: string): Promise<OnlinePayment> {
    const row = await prisma.onlinePayment.findUniqueOrThrow({ where: { id } });
    if (row.status !== 'PAID' || row.refundId) return row;
    const amount = rupees(row.amountPaise), reference = row.razorpayPaymentId!;
    try {
      if (row.purpose === 'COUNTER_BILL') {
        await POSService.checkout({ ...(row.payload as any), paidAmount: amount }, { payment: { id: row.id, amount, reference } });
      } else {
        // The key makes a repeat return the order already placed.
        const orderId = row.purpose === 'FRANCHISE_ORDER'
          ? (await FranchiseOrderService.createOrder({ ...(row.payload as any), idempotencyKey: `rzp-${row.id}`, userId: row.createdById || 'online' })).id
          : row.targetId!;
        // Set when a franchise paid HQ (not when a branch collected from its own customer).
        const fromFranchise = await prisma.$transaction(async tx => {
          await tx.$queryRaw`SELECT id FROM "OnlinePayment" WHERE id = ${id} FOR UPDATE`;
          const now = await tx.onlinePayment.findUniqueOrThrow({ where: { id } });
          if (now.status !== 'PAID' || now.refundId) return null;
          let resultNumber: string, payer: string | null = null;
          if (row.purpose === 'INVOICE') {
            const invoice = await tx.invoice.findUniqueOrThrow({ where: { id: orderId }, include: { order: true } });
            const o = invoice.order;
            await FinanceService.createPayment({
              tx, amount, flow: 'IN', status: 'PAID', method: 'ONLINE', sourceAccount: 'ONLINE', franchiseId: row.franchiseId, [VERIFIED_ONLINE]: true,
              idempotencyKey: `rzp:${id}`, reference, invoiceId: invoice.id, orderId: o.id, type: 'INVOICE_LINKED', sourceModule: 'POS',
              linkedDocType: 'INVOICE', linkedDocId: invoice.id,
              entityType: o.partyType || 'CUSTOMER', entityId: (o.partyType && o.partyType !== 'CUSTOMER' ? o.partyId : o.customerId || o.partyId) || undefined,
              createdBy: row.createdBy || 'RAZORPAY',
            });
            resultNumber = o.invoiceNum;
            if (o.partyType === 'FRANCHISE') payer = o.partyId;
          } else {
            const order = await FranchiseOrderService.recordOnlinePayment(tx, orderId, { onlinePaymentId: id, amount, reference, paidBy: row.createdBy });
            resultNumber = order.orderNumber;
            payer = order.franchiseId;
          }
          await tx.onlinePayment.update({ where: { id }, data: { status: 'POSTED', postedAt: new Date(), problem: null, resultId: orderId, resultNumber } });
          return payer && { franchiseId: payer, number: resultNumber };
        });
        if (fromFranchise) await announceFranchisePayment('ONLINE', { id, amount, ...fromFranchise });
      }
    } catch (error) {
      console.error(`[razorpay] payment ${id} is paid but not booked:`, messageOf(error));
      await prisma.onlinePayment.updateMany({ where: { id, status: 'PAID' }, data: { problem: messageOf(error) } });
    }
    await this.bookFee(id);
    return prisma.onlinePayment.findUniqueOrThrow({ where: { id } });
  }

  /** Razorpay keeps its fee before paying the bank, so the Online balance must go down by it. */
  private static async bookFee(id: string) {
    try {
      const claimed = await prisma.onlinePayment.updateMany({ where: { id, status: 'POSTED', feeExpenseId: null, feePaise: { gt: 0 } }, data: { feeExpenseId: 'BOOKING' } });
      if (!claimed.count) return;
      const row = await prisma.onlinePayment.findUniqueOrThrow({ where: { id } });
      try {
        const account = await operationAccount('ONLINE', row.collectorId);
        const expense = await FinanceService.addExpense({
          franchiseId: account!.franchiseId, category: 'Payment Gateway Charges', payee: 'Razorpay', amount: rupees(row.feePaise!), isPaidImmediately: true,
          accountId: account!.id, paymentMode: 'ONLINE', description: `Fee on ${row.razorpayPaymentId} (${row.resultNumber})`, createdBy: 'RAZORPAY',
        });
        await prisma.onlinePayment.update({ where: { id }, data: { feeExpenseId: expense.id } });
      } catch (error) {
        await prisma.onlinePayment.update({ where: { id }, data: { feeExpenseId: null } });
        throw error;
      }
    } catch (error) {
      console.error(`[razorpay] fee of ${id} not booked:`, messageOf(error));
    }
  }

  static async list(user: User, query: { status?: unknown; page?: unknown }) {
    const page = Math.max(1, Math.floor(Number(query.page) || 1)), pageSize = 25;
    const scope = isSuperAdmin(user) ? {} : { franchiseId: user.franchiseId || '__NONE__' };
    const where = {
      ...scope,
      ...(query.status === 'PROBLEM' ? { status: 'PAID' } : typeof query.status === 'string' && query.status ? { status: query.status } : { status: { not: 'CLOSED' } }),
    };
    const [rows, total, problems] = await Promise.all([
      prisma.onlinePayment.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * pageSize, take: pageSize }),
      prisma.onlinePayment.count({ where }),
      prisma.onlinePayment.count({ where: { ...scope, status: 'PAID' } }),
    ]);
    const names = new Map((await prisma.franchise.findMany({ where: { id: { in: rows.flatMap(r => r.collectorId || []) } }, select: { id: true, name: true } })).map(f => [f.id, f.name]));
    return { items: rows.map(r => ({ ...view(r), collectedBy: r.collectorId ? names.get(r.collectorId) || 'Branch' : 'HQ' })), total, page, pageSize, problems };
  }

  /** Gives the whole amount back through Razorpay, then takes the receipt out of the books. */
  static async refund(user: User, id: string) {
    const row = await this.owned(user, id);
    // A branch gives back what its own Razorpay took; what it paid HQ is HQ's to refund.
    if (!isSuperAdmin(user) && !row.collectorId) throw new AppError('Only HQ can refund this payment.', 403);
    if (row.status === 'REFUNDED') return view(row);
    const keys = await keysFor(row);
    if (!keys) throw new AppError('This payment was taken with other Razorpay keys.', 409);
    if (!['PAID', 'POSTED'].includes(row.status) || !row.razorpayPaymentId) throw new AppError('There is no received payment to refund.', 409);
    if (row.status === 'POSTED' && row.purpose === 'COUNTER_BILL') throw new AppError('The goods were billed. Enter a Sales Return for this bill instead.', 409);
    const receipt = await prisma.payment.findUnique({ where: { idempotencyKey: `rzp:${id}` } });
    if (receipt && !receipt.isCancelled && receipt.accountId) {
      const account = await prisma.account.findUnique({ where: { id: receipt.accountId } });
      if ((account?.balance ?? 0) < receipt.paidAmount) throw new AppError(`The Online account has only ₹${account?.balance ?? 0}. It cannot cover this refund.`, 409);
    }
    const claimed = await prisma.onlinePayment.updateMany({ where: { id, status: row.status, refundId: null }, data: { refundId: 'STARTED' } });
    let refundId = row.refundId;
    if (claimed.count || refundId === 'STARTED') {
      // A refund whose answer was lost shows on the payment: never refund twice.
      const now = await razorpay(keys).payment(row.razorpayPaymentId);
      if ((now.amount_refunded || 0) >= row.amountPaise) refundId = 'refunded';
      else {
        try {
          refundId = (await razorpay(keys).refund(row.razorpayPaymentId, row.amountPaise, row.id)).id;
        } catch (error) {
          await prisma.onlinePayment.update({ where: { id }, data: { problem: `Refund not confirmed: ${messageOf(error)}` } });
          throw error;
        }
      }
      await prisma.onlinePayment.update({ where: { id }, data: { refundId } });
    }
    if (receipt && !receipt.isCancelled) {
      await FinanceService.cancelPayment(receipt.id, { ...user, label: nameOf(user) } as any, `Refunded online (${refundId})`, true);
    }
    const done = await prisma.onlinePayment.update({ where: { id }, data: { status: 'REFUNDED', problem: null } });
    await writeAuditLog(prisma as any, { module: 'FINANCE', action: 'ONLINE_PAYMENT_REFUNDED', recordId: id, newValue: { amount: rupees(row.amountPaise), refundId }, actor: { userId: user.userId, role: user.role, franchiseId: user.franchiseId ?? null, label: nameOf(user) } });
    return view(done);
  }

  /** Catches payments whose browser closed and whose webhook never came. */
  static async sweep() {
    const branches = await prisma.branchRazorpay.findMany({ select: { franchiseId: true } });
    for (const collectorId of [null, ...branches.map(b => b.franchiseId)]) {
      try { await this.sweepOne(collectorId); } catch (error) { console.warn('[razorpay] sweep of one account failed:', messageOf(error)); }
    }
  }

  private static async sweepOne(collectorId: string | null) {
    const keys = await keysOf(collectorId);
    if (!keys) return;
    const rows = await prisma.onlinePayment.findMany({
      where: {
        collectorId, mode: modeOf(keys),
        OR: [
          { status: 'PAID', problem: null },
          { status: 'CREATED', paymentLinkId: null, createdAt: { gt: new Date(Date.now() - 24 * 3600_000), lt: new Date(Date.now() - 120_000) } },
          { status: 'CREATED', paymentLinkId: { not: null }, createdAt: { gt: new Date(Date.now() - 30 * 24 * 3600_000) } },
        ],
      },
      orderBy: { updatedAt: 'asc' }, take: 40,
    });
    for (const row of rows) {
      try {
        const after = await this.check(row);
        // Moves it to the back of the queue, so every waiting payment gets its turn.
        if (after.status === 'CREATED') await prisma.onlinePayment.updateMany({ where: { id: row.id, status: 'CREATED' }, data: { updatedAt: new Date() } });
      } catch (error) { console.warn('[razorpay] check failed:', messageOf(error)); }
    }
  }
}

export function startOnlinePaymentSweep() {
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await OnlinePaymentService.sweep(); } catch { console.warn('[razorpay] sweep could not finish.'); } finally { busy = false; }
  }, 180_000).unref();
}
