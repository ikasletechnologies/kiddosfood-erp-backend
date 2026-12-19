import prisma from '../../lib/prisma';

/**
 * `where` for one branch's books. HQ's records are kept both under HQ's own
 * franchise id and with no branch at all, so HQ's books are the two together.
 * No id: every branch.
 */
export async function booksWhere(franchiseId?: string | null): Promise<any> {
  if (!franchiseId) return {};
  const franchise = await prisma.franchise.findUnique({ where: { id: franchiseId }, select: { isHQ: true } });
  return franchise?.isHQ ? { OR: [{ franchiseId }, { franchiseId: null }] } : { franchiseId };
}

/** What is owed to each vendor on a date, from the vendor ledger (negative: the vendor holds our advance). */
export async function vendorBalances(scope: any, asOf?: Date | null): Promise<Array<{ name: string; balance: number }>> {
  const rows = await prisma.vendorLedger.groupBy({
    by: ['vendorId', 'type'],
    where: { vendor: scope, ...(asOf ? { createdAt: { lte: asOf } } : {}) },
    _sum: { amount: true },
  });
  const net = new Map<string, number>();
  for (const r of rows) net.set(r.vendorId, (net.get(r.vendorId) || 0) + (r.type === 'CREDIT' ? 1 : -1) * (r._sum.amount || 0));
  const vendors = await prisma.vendor.findMany({ where: { id: { in: [...net.keys()] } }, select: { id: true, name: true }, orderBy: { name: 'asc' } });
  return vendors
    .map(v => ({ name: v.name, balance: Math.round(net.get(v.id)! * 100) / 100 }))
    .filter(v => Math.abs(v.balance) >= 0.01);
}
