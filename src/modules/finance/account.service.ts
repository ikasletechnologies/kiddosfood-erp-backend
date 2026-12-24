import prisma from '../../lib/prisma';
import { FranchiseService } from '../franchise/franchise.service';
import { PaymentValidationError } from '../../utils/errors';
import { AppError } from '../../middleware/error.middleware';
import { actorFromUser, writeAuditLog } from '../../lib/audit-log';
import { ensureOperationAccounts, operationAccount, operationKind } from './operation-accounts';


/** Everything that can point at an account. One row in any of them means the account is in use. */
const ACCOUNT_HISTORY = { payments: true, expenses: true, cheques: true, vendorLedgers: true, customerLedgers: true } as const;
const hasHistory = (count: Record<keyof typeof ACCOUNT_HISTORY, number>) => Object.values(count).some(n => n > 0);

/**
 * AccountService
 * The central engine for managing money containers (Cash, Bank, UPI).
 * This service ensures that every balance change is tracked and atomic.
 */
export class AccountService {
  /**
   * Adjust an account balance.
   * This should only be called from within a transaction that also records
   * the source of the money movement (Payment, Expense, or Sale).
   */
  static async adjustBalance(
    tx: any, 
    accountId: string, 
    amount: number, 
    action: 'INFLOW' | 'OUTFLOW'
  ) {
    if (!(amount > 0) || !Number.isFinite(amount)) return; // No zero, negative or NaN adjustments

    // Atomic increment/decrement: the previous read-then-write let two
    // concurrent movements on the same account overwrite each other.
    const result = await tx.account.updateMany({
      where: { id: accountId },
      data: { balance: action === 'INFLOW' ? { increment: amount } : { decrement: amount } }
    });
    if (result.count === 0) throw new Error(`Financial Account not found: ${accountId}`);
    return tx.account.findUnique({ where: { id: accountId } });
  }

  /**
   * Conditional atomic debit: succeeds only if the balance covers `amount`
   * at the moment of the write (no read-check-write race). Returns false
   * when funds are insufficient.
   */
  static async debitIfSufficient(tx: any, accountId: string, amount: number): Promise<boolean> {
    if (!(amount > 0) || !Number.isFinite(amount)) return true;
    const result = await tx.account.updateMany({
      where: { id: accountId, balance: { gte: amount - 0.0001 } },
      data: { balance: { decrement: amount } }
    });
    return result.count === 1;
  }

  static async getAccounts(franchiseId?: any) {
    const realFranchiseId = (typeof franchiseId === 'object' && franchiseId !== null) ? franchiseId.franchiseId : franchiseId;
    const hq = await FranchiseService.getHqFranchiseOrNull();
    const all = realFranchiseId === 'all'; // only a Super Admin can ask for it (see AccountController)
    const scopeFranchiseId = (typeof realFranchiseId === 'string' && realFranchiseId && realFranchiseId !== 'hq') ? realFranchiseId : (hq?.id || null);
    // franchiseId null is the established "HQ-owned" convention (POS checkout
    // falls back to `franchiseId: fid || null` accounts too), so HQ's scope
    // includes those — otherwise an HQ Cash/Bank account stored that way never
    // appeared and Payment-In showed "no active account" for HQ.
    const scopeWhere = all || !scopeFranchiseId
      ? {}
      : hq && scopeFranchiseId === hq.id
        ? { OR: [{ franchiseId: scopeFranchiseId }, { franchiseId: null }] }
        : { franchiseId: scopeFranchiseId };
    if (scopeFranchiseId && !all) await ensureOperationAccounts(scopeFranchiseId);
    // Closed accounts keep their history but can no longer be chosen.
    const accounts = await prisma.account.findMany({
      where: { ...scopeWhere, status: 'ACTIVE' },
      orderBy: { name: 'asc' },
      include: {
        // Only posted, non-cancelled payments count as "activity" — same
        // convention as the Day Book / All Transactions reports.
        payments: { where: { status: 'PAID', isCancelled: false }, orderBy: { createdAt: 'desc' }, take: 1 },
        expenses: { orderBy: { createdAt: 'desc' }, take: 1 },
        _count: { select: ACCOUNT_HISTORY }
      }
    });

    // Add a virtual 'lastTransaction' property for the UI
    return accounts.map(({ _count, ...acc }) => {
      const lastPayment = acc.payments[0];
      const lastExpense = acc.expenses[0];

      let lastTransaction: any = null;
      if (lastPayment && (!lastExpense || lastPayment.createdAt > lastExpense.createdAt)) {
        lastTransaction = { type: 'INFLOW', amount: lastPayment.paidAmount, date: lastPayment.createdAt, note: 'Payment Received' };
      } else if (lastExpense) {
        // Expense.description is NOT a display string — the expense form
        // (accounting/expenses/page.tsx handleSave) JSON-stringifies its
        // line items/GST toggle/note into it for its own reconstruction on
        // edit. payee/category are the clean, human-readable fields.
        lastTransaction = { type: 'OUTFLOW', amount: lastExpense.amount, date: lastExpense.createdAt, note: lastExpense.payee || lastExpense.category || 'Business Expense' };
      }

      return { ...acc, operation: operationKind(acc), lastTransaction, hasHistory: hasHistory(_count) };
    });
  }

  // Above this, an opening balance is almost certainly a typo (extra zeros,
  // a pasted value) rather than a real business figure — nothing in this
  // codebase validated `balance` before, which is how one account ended up
  // with a ~2e16 opening balance that then propagated into every summary card.
  static readonly MAX_ACCOUNT_BALANCE = 1_000_000_000_000; // ₹1 trillion

  static async createAccount(data: { name: string, type: 'CASH' | 'BANK' | 'UPI', balance?: number, franchiseId?: string }) {
    // 1. Prevent duplicate accounts
    const existing = await prisma.account.findFirst({
      where: {
        name: { equals: data.name, mode: 'insensitive' },
        franchiseId: data.franchiseId || null
      }
    });

    if (existing) {
      throw new Error(`An account named "${data.name}" already exists.`);
    }

    const balance = data.balance || 0;
    if (!Number.isFinite(balance) || Math.abs(balance) > this.MAX_ACCOUNT_BALANCE) {
      throw new Error(`Opening balance ₹${balance.toLocaleString('en-IN')} is out of range. Please check the value (max ₹${this.MAX_ACCOUNT_BALANCE.toLocaleString('en-IN')}).`);
    }

    // 2. Generate ERP account code
    const count = await prisma.account.count();
    const accountCode = `ACC-${(count + 1).toString().padStart(3, '0')}`;

    return prisma.account.create({
      data: {
        name: data.name,
        type: data.type as any,
        balance,
        accountCode,
        status: 'ACTIVE',
        franchiseId: data.franchiseId || null
      }
    });
  }

  /**
   * Rename an account at any time. Its type and opening balance can be
   * corrected only until the account is used: after that, payments of its type
   * already point at it and its balance is the sum of those payments.
   */
  static async updateAccount(id: string, data: { name?: unknown; type?: unknown; balance?: unknown }, actor?: any) {
    return prisma.$transaction(async (tx) => {
      // Locked so a payment cannot land between the "is it used" check and the write.
      await tx.$queryRaw`SELECT id FROM "Account" WHERE id = ${id} FOR UPDATE`;
      const found = await tx.account.findUnique({ where: { id }, include: { _count: { select: ACCOUNT_HISTORY } } });
      if (!found) throw new AppError('Account not found', 404);
      const { _count, ...account } = found;
      const changes: { name?: string; type?: 'CASH' | 'BANK' | 'UPI'; balance?: number } = {};

      if (data.name !== undefined) {
        const name = typeof data.name === 'string' ? data.name.trim() : '';
        if (!name) throw new AppError('Account name is required.', 400);
        if (name !== account.name) {
          // HQ's accounts carry either HQ's id or none.
          const hqOwned = !(await this.branchOnly(account.franchiseId, tx));
          const same = await tx.account.findFirst({
            where: {
              id: { not: id },
              name: { equals: name, mode: 'insensitive' },
              ...(hqOwned ? { OR: [{ franchiseId: null }, { franchise: { isHQ: true } }] } : { franchiseId: account.franchiseId }),
            },
          });
          if (same) throw new AppError(`An account named "${name}" already exists.`, 400);
          changes.name = name;
        }
      }
      if (data.type !== undefined && data.type !== account.type) {
        if (!['CASH', 'BANK', 'UPI'].includes(data.type as string)) throw new AppError('Account type must be Cash, Bank or UPI.', 400);
        changes.type = data.type as 'CASH' | 'BANK' | 'UPI';
      }
      if (data.balance !== undefined && data.balance !== account.balance) {
        const balance = data.balance;
        if (typeof balance !== 'number' || !Number.isFinite(balance) || Math.abs(balance) > this.MAX_ACCOUNT_BALANCE) {
          throw new AppError(`Opening balance is not valid. Please check the value (max ₹${this.MAX_ACCOUNT_BALANCE.toLocaleString('en-IN')}).`, 400);
        }
        changes.balance = balance;
      }

      if ((changes.type || changes.balance !== undefined) && hasHistory(_count)) {
        throw new AppError('This account already has transactions, so only its name can be changed.', 400);
      }
      // The warehouse fund finds its account by this code and pays from it in cash.
      if (changes.type && account.accountCode === 'CW-FUND') {
        throw new AppError('The Central Warehouse fund must stay a cash account.', 400);
      }
      if (!Object.keys(changes).length) return account;

      const updated = await tx.account.update({ where: { id }, data: changes });
      await writeAuditLog(tx, {
        module: 'FINANCE',
        action: 'ACCOUNT_UPDATED',
        recordId: id,
        oldValue: Object.fromEntries(Object.keys(changes).map(key => [key, (account as any)[key]])),
        newValue: changes,
        actor: actorFromUser(actor),
      });
      return updated;
    });
  }

  static async deleteAccount(id: string) {
    // Check if account has transactions before deleting
    const account = await prisma.account.findUnique({
      where: { id },
      include: { _count: { select: ACCOUNT_HISTORY } }
    });

    if (operationKind(account)) throw new Error('The Cash and Online accounts cannot be deleted.');
    if (account && hasHistory(account._count)) {
      throw new Error("Cannot delete account with existing transaction history.");
    }

    return prisma.account.delete({ where: { id } });
  }

  static async getAccountById(id: string) {
    const account = await prisma.account.findUnique({
      where: { id },
      include: {
        payments: {
          orderBy: { createdAt: 'desc' },
          take: 20,
          // Additive join purely for transaction-history traceability (does
          // not affect balance/routing logic below). Payment already stores
          // its own copies of the bill number (linkedDocId) and party type
          // (entityType), but has no FK for a display name — entityId is a
          // generic id into whichever master table entityType names, with
          // no `include`-able relation. Order.customerName is the snapshot
          // POSService.checkout() already writes at sale time for every
          // party type (Customer/Dealer/Franchise alike — see
          // Order.customerName's schema comment), so this join resolves
          // "who paid" with zero extra per-payment lookups instead of a
          // three-way Customer/Dealer/Franchise special case here.
          include: { order: { select: { invoiceNum: true, partyType: true, customerName: true } } }
        },
        // NOTE: deliberately NOT included here. A paid Expense already has
        // exactly one real money-movement record: the Payment created by
        // FinanceService.addExpense/recordExpensePayment (sourceModule:
        // 'EXPENSE', linkedDocId: expense.id, flow: 'OUT'). The Expense row
        // itself is the bill/document, not a second transaction — for an
        // UNPAID/PARTIAL expense no money has moved at all. Pulling
        // `expenses` in here and rendering it as its own ledger row (as this
        // endpoint used to) double-counted every paid expense (one row from
        // `payments`, one from `expenses`) and rendered Expense.description
        // — a JSON blob the expense form serializes for its own line-items/
        // GST/note UI, see accounting/expenses/page.tsx handleSave — as if
        // it were a user-facing Particulars string.
        // Same reasoning as `expenses` above, for the identical bug:
        // FinanceService.createPayment writes a VendorLedger/CustomerLedger
        // row with this SAME accountId for every payment it posts
        // (referenceType PAYMENT/ADVANCE, referenceId: payment.id) — that's
        // the vendor/customer-side mirror of the Payment row already
        // included above, not a second real transaction. Every
        // VendorLedger/CustomerLedger row that ever gets an accountId comes
        // from that one path (confirmed: recognizeLiability/recognizeReturn/
        // recordAdvancePayment never set accountId), so including them here
        // doubled every vendor/customer payment as a +/- pair with the same
        // amount and near-identical timestamp.
      }
    });

    if (!account) return null;

    // Expense traceability for the Payment rows above: linkedDocId points
    // at the Expense that was paid, but (like entityId) it's a generic id
    // with no Prisma relation, so resolve expenseNumber/category/payee with
    // one small extra lookup — same "additive join, doesn't touch balance/
    // routing" shape as the Order join above.
    const expenseIds = Array.from(new Set(
      account.payments
        .filter((p) => p.sourceModule === 'EXPENSE' && p.linkedDocId)
        .map((p) => p.linkedDocId as string)
    ));
    const linkedExpenses = expenseIds.length
      ? await prisma.expense.findMany({
          where: { id: { in: expenseIds } },
          select: { id: true, expenseNumber: true, category: true, payee: true }
        })
      : [];
    const expenseById = new Map(linkedExpenses.map((e) => [e.id, e]));

    return {
      ...account,
      // Reference fields the account-detail transaction history row needs
      // to trace a POS-generated payment back to its sale: Bill Number,
      // Party Type, Party Name. Falls back to the payment's own fields for
      // any row not linked to an Order (e.g. a manual/expense entry), so
      // existing non-POS rows keep rendering exactly as before.
      payments: account.payments.map((p) => {
        const linkedExpense = p.sourceModule === 'EXPENSE' && p.linkedDocId
          ? expenseById.get(p.linkedDocId)
          : undefined;
        return {
          ...p,
          billNumber: p.linkedDocId || p.order?.invoiceNum || null,
          partyType: p.entityType || p.order?.partyType || null,
          partyName: p.order?.customerName || p.transactionRef || null,
          // Expense traceability (undefined for every non-expense row).
          // `payee` falls back to Payment.entityId, which addExpense/
          // recordExpensePayment already populate with expense.payee ||
          // expense.category — clean text, never the raw JSON description.
          expenseId: linkedExpense ? p.linkedDocId : undefined,
          expenseNumber: linkedExpense?.expenseNumber || undefined,
          category: linkedExpense?.category || undefined,
          payee: linkedExpense?.payee || (p.sourceModule === 'EXPENSE' ? p.entityId || undefined : undefined),
        };
      })
    };
  }

  /**
   * Validate account eligibility for a payment mode.
   * Throws PaymentValidationError with machine-readable codes on any failure.
   */
  /** The franchise id of a branch; undefined for HQ, whose accounts may carry its id or none. */
  static async branchOnly(franchiseId: string | null | undefined, db: any = prisma): Promise<string | undefined> {
    if (!franchiseId) return undefined;
    const franchise = await db.franchise.findUnique({ where: { id: franchiseId }, select: { isHQ: true } });
    return franchise && !franchise.isHQ ? franchiseId : undefined;
  }

  static async validateAccountForPayment(
    paymentMode: string,
    sourceAccount?: string,
    franchiseId?: string | null,
    chequeDetails?: { chequeNumber?: string; chequeDate?: any; bankName?: string },
    tx?: any
  ) {
    const db = tx || prisma;
    const modeUpper = (paymentMode || '').trim().toUpperCase().replace(/\s+/g, '_');

    // A branch's money moves only through the branch's own accounts.
    if (franchiseId && sourceAccount && sourceAccount.length > 20) {
      const [branch, chosen] = await Promise.all([
        db.franchise.findUnique({ where: { id: franchiseId }, select: { isHQ: true } }),
        db.account.findUnique({ where: { id: sourceAccount }, select: { franchiseId: true } }),
      ]);
      if (branch && !branch.isHQ && chosen && chosen.franchiseId !== franchiseId) {
        throw new PaymentValidationError('INVALID_ACCOUNT_FOR_PAYMENT_MODE', 'The selected account does not belong to this franchise.');
      }
    }

    // No account named: the owner's own Cash or Online account.
    const named = !!sourceAccount && sourceAccount.length > 20;
    if (!named && modeUpper === 'ONLINE') {
      const online = await operationAccount('ONLINE', franchiseId, db);
      if (!online) throw new PaymentValidationError('ONLINE_NOT_AVAILABLE', 'This branch has not connected its own Razorpay yet. Choose Cash or Credit.');
      return online;
    }

    // 1. CASH Mode
    if (modeUpper === 'CASH') {
      let account: any = null;
      if (sourceAccount && sourceAccount.length > 20) {
        account = await db.account.findUnique({ where: { id: sourceAccount } });
        if (!account) {
          throw new PaymentValidationError(
            'INVALID_ACCOUNT_FOR_PAYMENT_MODE',
            'The selected cash account was not found.'
          );
        }
      } else {
        account = await db.account.findFirst({
          where: {
            type: 'CASH',
            status: 'ACTIVE',
            accountCode: { startsWith: 'OP-CASH:' },
            franchise: franchiseId ? { id: franchiseId } : { isHQ: true }
          }
        }) || await db.account.findFirst({
          where: {
            type: 'CASH',
            status: 'ACTIVE',
            ...(franchiseId ? { franchiseId } : {})
          }
        });
        // HQ's own cash account may carry no franchise id (see branchOnly).
        if (!account && franchiseId && !(await this.branchOnly(franchiseId, db))) {
          account = await db.account.findFirst({ where: { type: 'CASH', status: 'ACTIVE', franchiseId: null } });
        }
        if (!account) account = await operationAccount('CASH', franchiseId, db);
      }

      if (!account) {
        throw new PaymentValidationError(
          'CASH_ACCOUNT_NOT_CONFIGURED',
          'No active cash account is configured. Please create or activate a cash account before receiving a cash payment.'
        );
      }
      if (account.status !== 'ACTIVE') {
        throw new PaymentValidationError(
          'ACCOUNT_INACTIVE',
          'The selected cash account is inactive. Please select an active account.'
        );
      }
      if (account.type !== 'CASH') {
        throw new PaymentValidationError(
          'INVALID_ACCOUNT_FOR_PAYMENT_MODE',
          'The selected account is not a Cash account.'
        );
      }
      return account;
    }

    // 2. BANK Mode (BANK, BANK_TRANSFER, NEFT, RTGS, IMPS)
    if (
      modeUpper === 'BANK' ||
      modeUpper === 'BANK_TRANSFER' ||
      modeUpper === 'NEFT' ||
      modeUpper === 'RTGS' ||
      modeUpper === 'IMPS'
    ) {
      const activeBankCount = await db.account.count({
        where: {
          type: 'BANK',
          status: 'ACTIVE',
          ...(franchiseId ? { franchiseId } : {})
        }
      });
      if (activeBankCount === 0) {
        throw new PaymentValidationError(
          'BANK_ACCOUNT_NOT_CONFIGURED',
          'No bank account is configured. Please add a bank account before receiving this payment.'
        );
      }

      if (!sourceAccount || sourceAccount.length <= 20) {
        throw new PaymentValidationError(
          'BANK_ACCOUNT_REQUIRED',
          'Please select the bank account where this payment was received.'
        );
      }

      const account = await db.account.findUnique({ where: { id: sourceAccount } });
      if (!account) {
        throw new PaymentValidationError(
          'INVALID_ACCOUNT_FOR_PAYMENT_MODE',
          'The selected bank account was not found.'
        );
      }
      if (account.status !== 'ACTIVE') {
        throw new PaymentValidationError(
          'ACCOUNT_INACTIVE',
          'The selected bank account is inactive. Please select an active account.'
        );
      }
      if (account.type !== 'BANK') {
        throw new PaymentValidationError(
          'INVALID_ACCOUNT_FOR_PAYMENT_MODE',
          'The selected account is not a Bank account.'
        );
      }
      return account;
    }

    // 3. UPI / ONLINE Mode (UPI, CARD, WALLET, ONLINE)
    if (
      modeUpper === 'UPI' ||
      modeUpper === 'CARD' ||
      modeUpper === 'WALLET' ||
      modeUpper === 'ONLINE'
    ) {
      const eligibleAccountsCount = await db.account.count({
        where: {
          type: { in: ['UPI', 'BANK'] },
          status: 'ACTIVE',
          ...(franchiseId ? { franchiseId } : {})
        }
      });
      if (eligibleAccountsCount === 0) {
        throw new PaymentValidationError(
          'UPI_ACCOUNT_NOT_CONFIGURED',
          'No Bank/UPI account is configured. Please configure an account before receiving an online payment.'
        );
      }

      if (!sourceAccount || sourceAccount.length <= 20) {
        throw new PaymentValidationError(
          'UPI_ACCOUNT_REQUIRED',
          'Please select the Bank or UPI account for this online payment.'
        );
      }

      const account = await db.account.findUnique({ where: { id: sourceAccount } });
      if (!account) {
        throw new PaymentValidationError(
          'INVALID_ACCOUNT_FOR_PAYMENT_MODE',
          'The selected UPI/Bank account was not found.'
        );
      }
      if (account.status !== 'ACTIVE') {
        throw new PaymentValidationError(
          'ACCOUNT_INACTIVE',
          'The selected account is inactive. Please select an active account.'
        );
      }
      if (account.type !== 'UPI' && account.type !== 'BANK') {
        throw new PaymentValidationError(
          'INVALID_ACCOUNT_FOR_PAYMENT_MODE',
          'The selected account is not valid for UPI/Online payments.'
        );
      }
      return account;
    }

    // 4. CHEQUE Mode
    if (modeUpper === 'CHEQUE') {
      const chequeNum = chequeDetails?.chequeNumber;
      const chequeDt = chequeDetails?.chequeDate;
      if (!chequeNum || !chequeDt) {
        throw new PaymentValidationError(
          'CHEQUE_DETAILS_REQUIRED',
          'Cheque details (bank name, cheque number, cheque date) are required for cheque payments.'
        );
      }

      if (!sourceAccount || sourceAccount.length <= 20) {
        throw new PaymentValidationError(
          'BANK_ACCOUNT_REQUIRED',
          'Please select the bank account for this cheque payment.'
        );
      }

      const account = await db.account.findUnique({ where: { id: sourceAccount } });
      if (!account) {
        throw new PaymentValidationError(
          'INVALID_ACCOUNT_FOR_PAYMENT_MODE',
          'The selected bank account for cheque was not found.'
        );
      }
      if (account.status !== 'ACTIVE') {
        throw new PaymentValidationError(
          'ACCOUNT_INACTIVE',
          'The selected bank account is inactive. Please select an active account.'
        );
      }
      if (account.type !== 'BANK') {
        throw new PaymentValidationError(
          'INVALID_ACCOUNT_FOR_PAYMENT_MODE',
          'The selected account is not a Bank account.'
        );
      }
      return account;
    }

    // 5. Fallback for any other mode
    if (sourceAccount && sourceAccount.length > 20) {
      const account = await db.account.findUnique({ where: { id: sourceAccount } });
      if (!account) {
        throw new PaymentValidationError(
          'INVALID_ACCOUNT_FOR_PAYMENT_MODE',
          'The selected target account was not found.'
        );
      }
      if (account.status !== 'ACTIVE') {
        throw new PaymentValidationError(
          'ACCOUNT_INACTIVE',
          'The selected account is inactive. Please select an active account.'
        );
      }
      return account;
    }

    throw new PaymentValidationError(
      'INVALID_ACCOUNT_FOR_PAYMENT_MODE',
      'Valid destination account is required for this payment.'
    );
  }
}

