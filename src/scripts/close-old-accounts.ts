/**
 * Leaves only Cash and Online. An account that was never used is deleted. A
 * used one is closed: its balance is taken to zero with a dated closing entry
 * and it can no longer be chosen; its past payments and bills stay as they are.
 *
 *   npx tsx src/scripts/close-old-accounts.ts            shows what would happen
 *   npx tsx src/scripts/close-old-accounts.ts --apply    does it (back up first)
 */
import 'dotenv/config';
import prisma from '../lib/prisma';
import { ensureOperationAccounts, operationKind } from '../modules/finance/operation-accounts';
import { writeAuditLog } from '../lib/audit-log';

const apply = process.argv.includes('--apply');
const counts = { payments: true, expenses: true, cheques: true, vendorLedgers: true, customerLedgers: true } as const;

export async function closeOldAccounts(write: boolean) {
  const report: Array<{ name: string; owner: string; balance: number; action: string }> = [];
  await prisma.$transaction(async tx => {
    if (write) for (const f of await tx.franchise.findMany({ select: { id: true } })) await ensureOperationAccounts(f.id, tx);
    await tx.$queryRaw`SELECT id FROM "Account" ORDER BY id FOR UPDATE`;
    const accounts = await tx.account.findMany({ where: { status: 'ACTIVE' }, include: { _count: { select: counts }, franchise: { select: { name: true } } }, orderBy: { name: 'asc' } });
    for (const a of accounts) {
      if (operationKind(a)) continue;
      const used = Object.values(a._count).some(n => n > 0);
      report.push({ name: a.name, owner: a.franchise?.name || 'HQ', balance: a.balance, action: used ? 'close' : 'delete' });
      if (!write) continue;
      if (!used) { await tx.account.delete({ where: { id: a.id } }); }
      else {
        const amount = Math.round(Math.abs(a.balance) * 100) / 100;
        if (amount > 0) {
          await tx.payment.create({
            data: {
              paidAmount: amount, flow: a.balance > 0 ? 'OUT' : 'IN', type: 'INTERNAL_TRANSFER', sourceModule: 'TRANSFER', linkedDocType: 'TRANSFER',
              paymentMode: a.type === 'CASH' ? 'CASH' : a.type === 'UPI' ? 'UPI' : 'BANK_TRANSFER', status: 'PAID', accountId: a.id, entityType: 'ACCOUNT', entityId: a.id,
              idempotencyKey: `account-closed:${a.id}`, transactionRef: `${a.name} closed`, createdBy: 'SYSTEM',
            },
          });
        }
        await tx.account.update({ where: { id: a.id }, data: { balance: 0, status: 'INACTIVE' } });
      }
      await writeAuditLog(tx, { module: 'FINANCE', action: used ? 'ACCOUNT_CLOSED' : 'ACCOUNT_DELETED', recordId: a.id, oldValue: { name: a.name, type: a.type, balance: a.balance }, actor: { label: 'close-old-accounts' } });
    }
  }, { timeout: 120000 });
  return report;
}

if (require.main === module) {
  closeOldAccounts(apply)
    .then(rows => { console.table(rows); console.log(apply ? 'Done.' : 'Nothing was changed. Run again with --apply.'); })
    .catch(e => { console.error(e); process.exitCode = 1; })
    .finally(() => prisma.$disconnect());
}
