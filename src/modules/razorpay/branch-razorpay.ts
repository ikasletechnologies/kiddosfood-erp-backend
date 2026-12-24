import prisma from '../../lib/prisma';
import { AppError } from '../../middleware/error.middleware';
import { writeAuditLog } from '../../lib/audit-log';
import { decryptField, encryptField } from '../../lib/field-crypto';
import { isSuperAdmin } from '../../utils/ownership.util';
import { operationAccount } from '../finance/operation-accounts';
import { hqKeys, modeOf, razorpay, RazorpayKeys } from './razorpay.client';

type User = { userId: string; role: string; franchiseId?: string | null; fullName?: string; email?: string };

/**
 * The keys that take a payment: HQ's (no collector) or a branch's own.
 * Disconnected keys still answer for payments already started.
 */
export async function keysOf(collectorId: string | null, onlyActive = false): Promise<RazorpayKeys | null> {
  if (!collectorId) return hqKeys();
  const row = await prisma.branchRazorpay.findUnique({ where: { franchiseId: collectorId } });
  if (!row || (onlyActive && !row.active)) return null;
  return { keyId: row.keyId, secret: decryptField(row.keySecret), webhookSecret: row.webhookSecret ? decryptField(row.webhookSecret) : '' };
}

/** A branch manages its own connection; HQ can manage any branch's. */
async function branchOf(user: User, franchiseId: unknown): Promise<{ id: string; name: string }> {
  const id = isSuperAdmin(user) ? (typeof franchiseId === 'string' ? franchiseId : '') : user.franchiseId || '';
  const branch = id ? await prisma.franchise.findUnique({ where: { id }, select: { id: true, name: true, isHQ: true } }) : null;
  if (!branch) throw new AppError('Branch not found.', 404);
  if (branch.isHQ) throw new AppError('HQ\'s Razorpay keys are kept on the server.', 400);
  return branch;
}
const log = (db: any, user: User, action: string, branch: { id: string; name: string }, keyId: string) => writeAuditLog(db, {
  module: 'FINANCE', action, recordId: branch.id, newValue: { branch: branch.name, keyId },
  actor: { userId: user.userId, role: user.role, franchiseId: user.franchiseId ?? null, label: user.fullName || user.email || 'User' },
});

/** Which branches are connected. Never carries a secret. */
export async function listBranchRazorpay(user: User) {
  const rows = await prisma.franchise.findMany({
    where: isSuperAdmin(user) ? { isHQ: false } : { id: user.franchiseId || '__NONE__', isHQ: false },
    select: { id: true, name: true, razorpay: { select: { keyId: true, webhookSecret: true, active: true } } }, orderBy: { name: 'asc' },
  });
  return rows.map(({ id, name, razorpay: r }) => ({ franchiseId: id, name, connected: !!r?.active, mode: r?.active ? modeOf(r) : null, keyId: r?.active ? r.keyId : null, webhook: !!(r?.active && r.webhookSecret) }));
}

export async function connectBranchRazorpay(user: User, input: { franchiseId?: unknown; keyId?: unknown; keySecret?: unknown; webhookSecret?: unknown }) {
  const branch = await branchOf(user, input.franchiseId);
  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const keyId = text(input.keyId), secret = text(input.keySecret), webhookSecret = text(input.webhookSecret);
  if (!/^rzp_(test|live)_[A-Za-z0-9]{6,40}$/.test(keyId)) throw new AppError('Key ID must start with rzp_test_ or rzp_live_.', 400);
  if (!secret || secret.length > 200) throw new AppError('Enter the key secret.', 400);
  if (webhookSecret.length > 200) throw new AppError('The webhook secret is too long.', 400);
  // The same account as HQ would send the branch's money to HQ's bank.
  if (keyId === hqKeys()?.keyId || await prisma.branchRazorpay.findFirst({ where: { keyId, franchiseId: { not: branch.id } } })) {
    throw new AppError('These keys are already used by HQ or another branch. Use the branch\'s own Razorpay account.', 409);
  }
  const keys = { keyId, secret, webhookSecret }, gateway = razorpay(keys);
  await gateway.checkKeys();

  // Money still on its way was started with the old keys: another account cannot see it.
  const waiting = await prisma.onlinePayment.findFirst({
    where: {
      collectorId: branch.id, mode: modeOf(keys),
      OR: [{ status: 'PAID' }, { status: 'CREATED', createdAt: { gt: new Date(Date.now() - 30 * 24 * 3600_000) } }],
    },
    orderBy: { createdAt: 'desc' },
  });
  if (waiting) {
    try {
      if (waiting.razorpayPaymentId) await gateway.payment(waiting.razorpayPaymentId);
      else if (waiting.paymentLinkId) await gateway.link(waiting.paymentLinkId);
      else if (waiting.razorpayOrderId) await gateway.orderPayments(waiting.razorpayOrderId);
    } catch {
      throw new AppError(`These keys cannot see an earlier payment that is still open (${waiting.description}, ₹${waiting.amountPaise / 100}). Use keys of the same Razorpay account.`, 409);
    }
  }
  const same = await prisma.branchRazorpay.findUnique({ where: { franchiseId: branch.id } });
  const data = {
    keyId, keySecret: encryptField(secret), active: true, updatedBy: user.userId,
    // Left empty: the saved webhook secret stays.
    webhookSecret: webhookSecret ? encryptField(webhookSecret) : same?.webhookSecret ?? null,
  };
  await prisma.$transaction(async tx => {
    await tx.branchRazorpay.upsert({ where: { franchiseId: branch.id }, create: { franchiseId: branch.id, ...data }, update: data });
    await operationAccount('ONLINE', branch.id, tx);
    await log(tx, user, 'BRANCH_RAZORPAY_CONNECTED', branch, keyId);
  });
  return (await listBranchRazorpay(user)).find(r => r.franchiseId === branch.id);
}

/** Stops new online payments. Ones already started are still checked with the saved keys. */
export async function disconnectBranchRazorpay(user: User, franchiseId: unknown) {
  const branch = await branchOf(user, franchiseId);
  await prisma.$transaction(async tx => {
    const row = await tx.branchRazorpay.findUnique({ where: { franchiseId: branch.id } });
    if (!row?.active) return;
    await tx.branchRazorpay.update({ where: { franchiseId: branch.id }, data: { active: false, updatedBy: user.userId } });
    await log(tx, user, 'BRANCH_RAZORPAY_DISCONNECTED', branch, row.keyId);
  });
  return (await listBranchRazorpay(user)).find(r => r.franchiseId === branch.id);
}
