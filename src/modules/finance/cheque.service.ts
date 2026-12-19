import prisma from '../../lib/prisma';
import { ChequeStatus, ChequeType } from '@prisma/client';
import { FinanceService } from './finance.service';
import { AccountService } from './account.service';

export class ChequeService {
  static async getAll(franchiseId?: string) {
    return prisma.cheque.findMany({
      where: franchiseId ? { franchiseId } : {},
      include: { franchise: true },
      orderBy: { dueDate: 'asc' },
    });
  }

  static async create(data: any) {
    return prisma.cheque.create({
      data: {
        chequeNumber: data.chequeNumber,
        bankName: data.bankName,
        payeeName: data.payeeName,
        entityBranch: data.entityBranch,
        amount: parseFloat(data.amount),
        type: data.type as ChequeType,
        issueDate: new Date(data.issueDate),
        dueDate: new Date(data.dueDate),
        status: (data.status as ChequeStatus) || 'PENDING',
        franchiseId: data.franchiseId,
        notes: data.notes,
      },
    });
  }

  /**
   * Clearing a cheque must actually move money — previously this only flipped
   * the status enum with no effect on any Account balance or ledger. Bouncing
   * or re-marking Pending has no cash effect (money never moved), but clearing
   * a RECEIVABLE cheque is an inflow and clearing a PAYABLE cheque is an
   * outflow, posted through the same central FinanceService.createPayment used
   * everywhere else in the app.
   */
  static async updateStatus(id: string, status: ChequeStatus, accountId?: string) {
   return prisma.$transaction(async (tx) => {
    // One change at a time per cheque: two clicks must not post the money twice.
    await tx.$queryRaw`SELECT id FROM "Cheque" WHERE id = ${id} FOR UPDATE`;
    const cheque = await tx.cheque.findUnique({ where: { id } });
    if (!cheque) throw new Error('Cheque not found');
    if (status === cheque.status) return cheque;

    if (cheque.status === 'CLEARED') {
      const posted = await tx.payment.count({ where: { linkedDocId: cheque.id, sourceModule: 'MANUAL', isCancelled: false } });
      if (posted > 0) throw new Error('This cheque is cleared and its money is posted. Cancel its payment in Payments first, then change the cheque.');
    }

    if (status === 'CLEARED') {
      const clearingAccountId = accountId || cheque.accountId || undefined;
      if (!clearingAccountId) {
        throw new Error('An account is required to clear a cheque.');
      }

      await FinanceService.createPayment({
        tx,
        amount: cheque.amount,
        flow: cheque.type === 'RECEIVABLE' ? 'IN' : 'OUT',
        status: 'PAID',
        sourceAccount: clearingAccountId,
        method: 'CHEQUE',
        franchiseId: await AccountService.branchOnly(cheque.franchiseId),
        chequeNumber: cheque.chequeNumber,
        chequeDate: cheque.dueDate,
        bankName: cheque.bankName,
        sourceModule: 'MANUAL',
        linkedDocType: 'DIRECT',
        linkedDocId: cheque.id,
        entity: cheque.payeeName,
        transactionRef: cheque.chequeNumber,
        note: `Cheque ${cheque.chequeNumber} (${cheque.payeeName}) cleared`,
        createdBy: 'SYSTEM_CHEQUE'
      });

      return tx.cheque.update({
        where: { id },
        data: { status, accountId: clearingAccountId },
      });
    }

    return tx.cheque.update({
      where: { id },
      data: { status },
    });
   }, { timeout: 20000 });
  }

  static async getStats(franchiseId?: string) {
    const cheques = await prisma.cheque.findMany({
      where: franchiseId ? { franchiseId } : {},
    });

    const totalVolume = cheques.reduce((acc, c) => acc + c.amount, 0);
    const pendingClearance = cheques
      .filter((c) => c.status === 'PENDING')
      .reduce((acc, c) => acc + c.amount, 0);
    
    const today = new Date().toDateString();
    const clearedToday = cheques
      .filter(
        (c) =>
          c.status === 'CLEARED' &&
          new Date(c.updatedAt).toDateString() === today,
      )
      .reduce((acc, c) => acc + c.amount, 0);
    
    const bouncedRisk = cheques
      .filter((c) => c.status === 'BOUNCED')
      .reduce((acc, c) => acc + c.amount, 0);

    return {
      totalVolume,
      pendingClearance,
      clearedToday,
      bouncedRisk,
    };
  }
}
