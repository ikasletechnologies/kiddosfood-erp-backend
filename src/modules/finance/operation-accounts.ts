import prisma from '../../lib/prisma';

/**
 * Money is kept in two places only: Cash (HQ and every branch has its own) and
 * Online (what Razorpay collects, and what is paid from that bank): HQ's, and
 * each branch's that has connected its own Razorpay.
 * Credit is not an account; it is the balance still due on a bill.
 */
export type OperationKind = 'CASH' | 'ONLINE';
const PREFIX = { CASH: 'OP-CASH:', ONLINE: 'OP-ONLINE:' } as const;
const NAME = { CASH: 'Cash', ONLINE: 'Online (Razorpay)' } as const;

export const operationKind = (account?: { accountCode?: string | null } | null): OperationKind | null =>
  account?.accountCode?.startsWith(PREFIX.CASH) ? 'CASH' : account?.accountCode?.startsWith(PREFIX.ONLINE) ? 'ONLINE' : null;

/** Set by the Razorpay module on a receipt it has verified. A symbol, so no request body can carry it. */
export const VERIFIED_ONLINE = Symbol('verified online receipt');

/** The Cash or Online account of an owner (null = HQ), made on first use. A branch gets Online once it connects its own Razorpay. */
export async function operationAccount(kind: OperationKind, franchiseId?: string | null, db: any = prisma) {
  const hq = await db.franchise.findFirst({ where: { isHQ: true }, select: { id: true } });
  const owner = franchiseId || hq?.id;
  if (!owner) return null;
  const accountCode = PREFIX[kind] + owner;
  const found = await db.account.findUnique({ where: { accountCode } });
  if (found) return found;
  if (kind === 'ONLINE' && owner !== hq?.id && !(await db.branchRazorpay.findUnique({ where: { franchiseId: owner }, select: { franchiseId: true } }))) return null;
  // createMany + skipDuplicates: two first users at once make one account, and no error breaks the caller's transaction.
  await db.account.createMany({
    data: [{ name: NAME[kind], type: kind === 'CASH' ? 'CASH' : 'BANK', balance: 0, accountCode, status: 'ACTIVE', franchiseId: owner }],
    skipDuplicates: true,
  });
  return db.account.findUnique({ where: { accountCode } });
}

export async function ensureOperationAccounts(franchiseId?: string | null, db: any = prisma) {
  await operationAccount('CASH', franchiseId, db);
  await operationAccount('ONLINE', franchiseId, db);
}
