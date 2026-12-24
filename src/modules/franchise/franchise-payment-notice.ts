import prisma from '../../lib/prisma';
import SocketService from '../../lib/socket';

/**
 * PAID: the branch paid by hand, HQ has to confirm it. ONLINE: Razorpay already
 * put it with HQ. RECEIVED: HQ confirmed or recorded it.
 */
export type FranchisePaymentStep = 'PAID' | 'ONLINE' | 'RECEIVED';

/** Tells HQ and the branch about a payment. `id` is the same when a step is repeated. Never fails the payment. */
export async function announceFranchisePayment(step: FranchisePaymentStep, payment: { id: string; franchiseId: string; amount: number; number?: string | null }) {
  try {
    const franchise = await prisma.franchise.findUnique({ where: { id: payment.franchiseId }, select: { id: true, name: true } });
    if (!franchise) return;
    SocketService.notify('franchise-payment', franchise.id, { id: payment.id, step, amount: payment.amount, number: payment.number || null, franchiseId: franchise.id, franchise });
  } catch (error) {
    console.error('[Socket] Failed to emit franchise-payment', error);
  }
}

/** Branch payments HQ has not confirmed yet, one line per order. Newest first. */
export async function franchisePaymentsToConfirm() {
  const payments = await prisma.payment.findMany({
    where: { sourceModule: 'FRANCHISE', status: 'SUCCESS', isCancelled: false, approvedBy: null, linkedDocId: { not: null } },
    select: { linkedDocId: true, paidAmount: true, createdAt: true }, orderBy: { createdAt: 'desc' },
  });
  if (!payments.length) return [];
  const refs = [...new Set(payments.map(p => p.linkedDocId!))];
  const orders = await prisma.franchiseOrder.findMany({
    where: { status: { not: 'CANCELLED' }, OR: [{ orderNumber: { in: refs } }, { id: { in: refs } }] },
    select: { id: true, orderNumber: true, franchise: { select: { name: true } } },
  });
  return orders.map(o => {
    const mine = payments.filter(p => p.linkedDocId === o.orderNumber || p.linkedDocId === o.id);
    return { id: o.id, number: o.orderNumber, franchise: o.franchise.name, createdAt: mine[0].createdAt, amount: Math.round(mine.reduce((s, p) => s + p.paidAmount, 0) * 100) / 100 };
  }).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}
