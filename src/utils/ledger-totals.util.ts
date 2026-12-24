type LedgerRow = { type: string; amount: number; referenceType?: string | null; referenceId?: string | null };

const SETTLING = new Set(['PAYMENT', 'ADVANCE', 'REFUND', 'RETURN']);
const BILLING = new Set(['SALE', 'PURCHASE']);

/** What each document id was first posted as, so its reversal can be recognised. */
export function ledgerOrigins(rows: LedgerRow[]): Map<string, string> {
  const origins = new Map<string, string>();
  for (const r of rows) {
    if (r.referenceId && r.referenceType && r.referenceType !== 'ADJUSTMENT') origins.set(r.referenceId, r.referenceType);
  }
  return origins;
}

/**
 * Which total a ledger row belongs to. A cancelled payment is posted as an
 * ADJUSTMENT on the payment's own id: it takes back the payment, it is not a
 * new bill. In the same way a refund takes back money received, and an edited
 * or cancelled invoice changes the sale. Opening balances and manual
 * corrections have no document and go by their DEBIT/CREDIT type.
 */
export function ledgerSide(row: LedgerRow, billType: 'DEBIT' | 'CREDIT', origins: Map<string, string>): 'BILLED' | 'SETTLED' {
  const kind = row.referenceType === 'ADJUSTMENT' ? origins.get(row.referenceId || '') : row.referenceType;
  if (kind && SETTLING.has(kind)) return 'SETTLED';
  if (kind && BILLING.has(kind)) return 'BILLED';
  return row.type === billType ? 'BILLED' : 'SETTLED';
}

/**
 * Total billed and total settled of one party. `billType` is the side that
 * raises the balance: CREDIT for a vendor, DEBIT for a customer.
 * billed - settled is always the ledger balance.
 */
export function ledgerTotals(rows: LedgerRow[], billType: 'DEBIT' | 'CREDIT') {
  const origins = ledgerOrigins(rows);
  let billed = 0;
  let settled = 0;
  let payments = 0;
  let returns = 0;
  for (const r of rows) {
    const signed = r.type === billType ? r.amount || 0 : -(r.amount || 0);
    if (ledgerSide(r, billType, origins) === 'BILLED') {
      billed += signed;
      continue;
    }
    settled -= signed;
    const kind = r.referenceType === 'ADJUSTMENT' ? origins.get(r.referenceId || '') : r.referenceType;
    if (kind === 'PAYMENT') payments -= signed;
    if (kind === 'RETURN') returns -= signed;
  }
  const r2 = (n: number) => Math.round(n * 100) / 100 || 0;
  return { billed: r2(billed), settled: r2(settled), payments: r2(payments), returns: r2(returns) };
}
