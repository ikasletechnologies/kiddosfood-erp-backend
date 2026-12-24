// Purchase Order payment terms: what has to be paid to the vendor up front
// (advance) and what is paid later against the vendor bill.
//
//   IMMEDIATE        full amount when the goods / bill are received
//   ADVANCE_100      100% paid now, at PO creation
//   ADVANCE_PARTIAL  part paid now (advance), balance paid later
//   NET_<n>          full amount due n days after delivery
//
// An advance is real money: it leaves a cash / bank / UPI account through
// FinanceService.createPayment and is reserved against the PO (advanceApplied)
// so the vendor bill later nets it off.
import { AppError } from '../../middleware/error.middleware';

export const PO_PAYMENT_TERMS = ['IMMEDIATE', 'ADVANCE_100', 'ADVANCE_PARTIAL', 'NET_7', 'NET_15', 'NET_30', 'NET_45', 'NET_60'] as const;
export type POPaymentTerms = typeof PO_PAYMENT_TERMS[number];

/** Payment modes FinanceService can record for an advance (mapped 1:1 to PaymentMode). */
export const ADVANCE_PAYMENT_MODES = ['CASH', 'ONLINE', 'BANK_TRANSFER', 'NEFT', 'UPI'] as const;

const EPS = 0.01;
const round2 = (n: number) => Math.round(n * 100) / 100;

export interface AdvancePaymentInput {
  amount: number;
  accountId: string;
  method: string;
  reference?: string;
}

/** Validates the payment terms value (undefined / empty = IMMEDIATE). */
export function normalizePaymentTerms(value: unknown): POPaymentTerms {
  if (value === undefined || value === null || value === '') return 'IMMEDIATE';
  let v = String(value).trim().toUpperCase();
  if (v === 'ADVANCE') v = 'ADVANCE_100'; // vendor-master default terms value
  if (!(PO_PAYMENT_TERMS as readonly string[]).includes(v)) {
    throw new AppError(`Unknown payment terms "${value}".`, 400);
  }
  return v as POPaymentTerms;
}

/** Days after delivery for NET_<n> terms, otherwise null. */
export function netTermDays(terms: string | null | undefined): number | null {
  const m = /^NET_(\d+)$/.exec(String(terms || ''));
  return m ? Number(m[1]) : null;
}

/**
 * Parses `advancePayment` from the request. Returns null when absent or the
 * amount is 0 (nothing paid now). Throws 400 on an invalid amount, a missing
 * account or an unsupported payment mode.
 */
export function normalizeAdvancePayment(input: unknown): AdvancePaymentInput | null {
  if (input === undefined || input === null) return null;
  if (typeof input !== 'object') throw new AppError('advancePayment must be an object.', 400);
  const raw = input as Record<string, unknown>;
  const amount = typeof raw.amount === 'number' ? raw.amount : Number(raw.amount);
  if (!Number.isFinite(amount) || amount < 0) throw new AppError('Advance amount must be a valid non-negative number.', 400);
  if (amount === 0) return null;
  if (typeof raw.accountId !== 'string' || !raw.accountId.trim()) {
    throw new AppError('Select the account the advance is paid from.', 400);
  }
  const method = typeof raw.paymentMode === 'string' && raw.paymentMode ? raw.paymentMode.toUpperCase() : 'CASH';
  if (!(ADVANCE_PAYMENT_MODES as readonly string[]).includes(method)) {
    throw new AppError(`Unsupported payment mode "${raw.paymentMode}". Use one of: ${ADVANCE_PAYMENT_MODES.join(', ')}.`, 400);
  }
  const reference = typeof raw.reference === 'string' && raw.reference.trim() ? raw.reference.trim().slice(0, 120) : undefined;
  return { amount: round2(amount), accountId: raw.accountId.trim(), method, reference };
}

/**
 * Advance paid at PO creation must match the selected terms (drafts are
 * not checked — nothing is committed yet):
 *   ADVANCE_100      advance (credit used + paid now) = PO total
 *   ADVANCE_PARTIAL  0 < advance < PO total
 *   other terms      advance optional, never above the PO total
 */
export function assertAdvanceMatchesTerms(opts: { terms: POPaymentTerms; isDraft: boolean; advance: number; total: number }) {
  const { terms, isDraft, total } = opts;
  const advance = round2(opts.advance);
  if (advance > total + EPS) {
    throw new AppError(`Advance of ₹${advance.toFixed(2)} cannot exceed the Purchase Order total of ₹${total.toFixed(2)}.`, 400);
  }
  if (isDraft) return;
  if (terms === 'ADVANCE_100' && Math.abs(advance - total) > EPS) {
    throw new AppError(`Advance Payment (100%) requires paying the full Purchase Order total of ₹${total.toFixed(2)} now (entered ₹${advance.toFixed(2)}).`, 400);
  }
  if (terms === 'ADVANCE_PARTIAL') {
    if (advance <= EPS) throw new AppError('Advance Payment (Partial) requires an advance amount greater than zero.', 400);
    if (advance >= total - EPS) {
      throw new AppError('Advance Payment (Partial) must be less than the Purchase Order total. Use Advance Payment (100%) to pay in full.', 400);
    }
  }
}
