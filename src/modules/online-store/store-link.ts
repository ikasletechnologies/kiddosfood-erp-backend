import { createHmac, timingSafeEqual } from 'crypto';

/**
 * Signed messages between the ERP and the online store. Both sides hold the
 * same secret; each message carries the time it was sent and an HMAC of that
 * time and the exact body, so it can't be forged, changed or replayed later.
 */
const MAX_AGE_MS = 5 * 60_000;

export const storeUrl = () => (process.env.STORE_URL || '').trim().replace(/\/+$/, '');
const secret = () => {
  const value = (process.env.STORE_LINK_SECRET || '').trim();
  return value.length >= 32 ? value : '';
};
export const storeConfigured = () => Boolean(storeUrl() && secret());
export const canReceiveFromStore = () => Boolean(secret());

const signature = (timestamp: string, body: string) => createHmac('sha256', secret()).update(`${timestamp}.${body}`).digest('hex');

export function signedHeaders(body: string): Record<string, string> {
  const timestamp = String(Date.now());
  return { 'content-type': 'application/json', 'x-kiddos-timestamp': timestamp, 'x-kiddos-signature': signature(timestamp, body) };
}

export function isFromStore(timestamp: unknown, sent: unknown, body: string): boolean {
  if (!secret() || typeof timestamp !== 'string' || typeof sent !== 'string') return false;
  if (!(Math.abs(Date.now() - Number(timestamp)) <= MAX_AGE_MS)) return false;
  const expected = Buffer.from(signature(timestamp, body));
  const given = Buffer.from(sent);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export class StoreError extends Error {
  /** status 0: the store could not be reached. */
  constructor(message: string, public status: number) { super(message); }
}

/** Sends one event to the store and returns its answer; throws StoreError when it is refused or unreachable. */
export async function callStore(event: Record<string, unknown>): Promise<any> {
  if (!storeConfigured()) throw new StoreError('The online store is not connected. Set STORE_URL and STORE_LINK_SECRET on the ERP server.', 0);
  const body = JSON.stringify(event);
  let res: Response;
  try {
    res = await fetch(`${storeUrl()}/api/erp/events`, { method: 'POST', headers: signedHeaders(body), body, signal: AbortSignal.timeout(20_000) });
  } catch {
    throw new StoreError('The online store could not be reached. Please try again.', 0);
  }
  const reply: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new StoreError(reply?.message || `The online store answered with error ${res.status}.`, res.status);
  return reply;
}
