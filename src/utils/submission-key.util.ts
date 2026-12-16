import crypto from 'crypto';
import { AppError } from '../middleware/error.middleware';

/**
 * Retry-safe document creation without an extra column: the record's primary
 * key is derived from the key the client made for one Save, so the database's
 * own primary-key constraint guarantees a double click, a retry or two
 * parallel requests can only ever create one document.
 *
 * The user id is part of the hash, so one user's key can never resolve to a
 * document another user created.
 */
export function documentIdForSubmission(kind: 'SALE_INVOICE' | 'FRANCHISE_ORDER', userId: string | null | undefined, key: unknown): string | undefined {
  if (key === undefined || key === null || key === '') return undefined;
  if (typeof key !== 'string' || !/^[A-Za-z0-9_.:-]{8,100}$/.test(key)) throw new AppError('Invalid idempotency key.', 400);
  const hex = crypto.createHash('sha256').update(`${kind}:${userId || ''}:${key}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
