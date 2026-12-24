import crypto from 'crypto';
import { AppError } from '../../middleware/error.middleware';

export interface RzpPayment { id: string; order_id: string | null; status: string; amount: number; currency: string; fee?: number | null; amount_refunded?: number }
export interface RazorpayGateway {
  /** Throws when Razorpay does not accept the keys. */
  checkKeys(): Promise<void>;
  createOrder(input: { amount: number; receipt: string; notes: Record<string, string> }): Promise<{ id: string }>;
  orderPayments(orderId: string): Promise<RzpPayment[]>;
  payment(id: string): Promise<RzpPayment>;
  capture(id: string, amount: number): Promise<RzpPayment>;
  refund(id: string, amount: number, receipt: string): Promise<{ id: string }>;
  createLink(input: { amount: number; description: string; referenceId: string; customer?: { name?: string; contact?: string; email?: string } }): Promise<{ id: string; short_url: string }>;
  link(id: string): Promise<{ status: string; amount: number; payments: Array<{ payment_id: string; status: string }> }>;
  cancelLink(id: string): Promise<void>;
}

/** One Razorpay account: HQ's, or a branch's own. */
export interface RazorpayKeys { keyId: string; secret: string; webhookSecret: string }

const env = (name: string) => process.env[name]?.trim() || '';
export const hqKeys = (): RazorpayKeys | null => {
  const keyId = env('RAZORPAY_KEY_ID'), secret = env('RAZORPAY_KEY_SECRET');
  return keyId && secret ? { keyId, secret, webhookSecret: env('RAZORPAY_WEBHOOK_SECRET') } : null;
};
/** Test and live payments never mix: each saved payment remembers which keys made it. */
export const modeOf = (keys: Pick<RazorpayKeys, 'keyId'>) => (keys.keyId.startsWith('rzp_live_') ? 'live' : 'test');

const hmac = (secret: string, text: string | Buffer) => crypto.createHmac('sha256', secret).update(text).digest('hex');
const same = (a: string, b: unknown) => {
  if (typeof b !== 'string') return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
export const validCheckoutSignature = (keys: RazorpayKeys, orderId: string, paymentId: string, signature: unknown) =>
  same(hmac(keys.secret, `${orderId}|${paymentId}`), signature);
export const validWebhookSignature = (keys: RazorpayKeys, raw: string | Buffer, signature: unknown) =>
  !!keys.webhookSecret && same(hmac(keys.webhookSecret, raw), signature);

async function request(keys: RazorpayKeys, path: string, body?: unknown): Promise<any> {
  if (process.env.PHASE1_DB_TESTS === '1') throw new AppError('Razorpay is not called from tests.', 502);
  let res: Response;
  try {
    res = await fetch(`https://api.razorpay.com/v1${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      signal: AbortSignal.timeout(20000),
      headers: {
        authorization: `Basic ${Buffer.from(`${keys.keyId}:${keys.secret}`).toString('base64')}`,
        'content-type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new AppError('Razorpay could not be reached. Please try again.', 502);
  }
  const data: any = await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401) throw new AppError('Razorpay refused the keys. Check the key id and secret.', 502);
    throw new AppError(`Razorpay: ${String(data?.error?.description || `error ${res.status}`).slice(0, 200)}`, 502);
  }
  return data;
}

const id = encodeURIComponent;
const live = (keys: RazorpayKeys): RazorpayGateway => {
  const send = (path: string, body?: unknown) => request(keys, path, body);
  return {
    checkKeys: async () => { await send('/payments?count=1'); },
    createOrder: i => send('/orders', { amount: i.amount, currency: 'INR', receipt: i.receipt, notes: i.notes }),
    orderPayments: async o => (await send(`/orders/${id(o)}/payments`)).items || [],
    payment: p => send(`/payments/${id(p)}`),
    capture: (p, amount) => send(`/payments/${id(p)}/capture`, { amount, currency: 'INR' }),
    refund: (p, amount, receipt) => send(`/payments/${id(p)}/refund`, { amount, receipt }),
    createLink: i => send('/payment_links', {
      amount: i.amount, currency: 'INR', description: i.description, reference_id: i.referenceId, accept_partial: false,
      ...(i.customer ? { customer: i.customer } : {}), notify: { sms: false, email: false }, reminder_enable: false,
    }),
    link: async l => { const d = await send(`/payment_links/${id(l)}`); return { ...d, payments: Array.isArray(d.payments) ? d.payments : d.payments ? [d.payments] : [] }; },
    cancelLink: async l => { await send(`/payment_links/${id(l)}/cancel`, {}); },
  };
};

let current = live;
export const razorpay = (keys: RazorpayKeys) => current(keys);
/** Tests put a pretend Razorpay here. */
export const useGateway = (make: ((keys: RazorpayKeys) => RazorpayGateway) | null) => { current = make || live; };
