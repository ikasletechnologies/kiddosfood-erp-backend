import crypto from 'crypto';
import { AppError } from '../../middleware/error.middleware';

export interface RzpPayment { id: string; order_id: string | null; status: string; amount: number; currency: string; fee?: number | null; amount_refunded?: number }
export interface RazorpayGateway {
  createOrder(input: { amount: number; receipt: string; notes: Record<string, string> }): Promise<{ id: string }>;
  orderPayments(orderId: string): Promise<RzpPayment[]>;
  payment(id: string): Promise<RzpPayment>;
  capture(id: string, amount: number): Promise<RzpPayment>;
  refund(id: string, amount: number, receipt: string): Promise<{ id: string }>;
  createLink(input: { amount: number; description: string; referenceId: string; customer?: { name?: string; contact?: string; email?: string } }): Promise<{ id: string; short_url: string }>;
  link(id: string): Promise<{ status: string; amount: number; payments: Array<{ payment_id: string; status: string }> }>;
  cancelLink(id: string): Promise<void>;
}

const env = (name: string) => process.env[name]?.trim() || '';
export const keyId = () => env('RAZORPAY_KEY_ID');
export const isConfigured = () => !!(keyId() && env('RAZORPAY_KEY_SECRET'));
/** Test and live payments never mix: each saved payment remembers which keys made it. */
export const razorpayMode = () => (keyId().startsWith('rzp_live_') ? 'live' : 'test');

const hmac = (secret: string, text: string | Buffer) => crypto.createHmac('sha256', secret).update(text).digest('hex');
const same = (a: string, b: unknown) => {
  if (typeof b !== 'string') return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
export const validCheckoutSignature = (orderId: string, paymentId: string, signature: unknown) =>
  !!env('RAZORPAY_KEY_SECRET') && same(hmac(env('RAZORPAY_KEY_SECRET'), `${orderId}|${paymentId}`), signature);
export const webhookReady = () => !!env('RAZORPAY_WEBHOOK_SECRET');
export const validWebhookSignature = (raw: string | Buffer, signature: unknown) =>
  webhookReady() && same(hmac(env('RAZORPAY_WEBHOOK_SECRET'), raw), signature);

async function send(path: string, body?: unknown, headers: Record<string, string> = {}): Promise<any> {
  if (process.env.PHASE1_DB_TESTS === '1') throw new AppError('Razorpay is not called from tests.', 502);
  if (!isConfigured()) throw new AppError('Online payment is not set up yet. Add the Razorpay keys on the server.', 503);
  let res: Response;
  try {
    res = await fetch(`https://api.razorpay.com/v1${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      signal: AbortSignal.timeout(20000),
      headers: {
        authorization: `Basic ${Buffer.from(`${keyId()}:${env('RAZORPAY_KEY_SECRET')}`).toString('base64')}`,
        'content-type': 'application/json', ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new AppError('Razorpay could not be reached. Please try again.', 502);
  }
  const data: any = await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401) throw new AppError('Razorpay refused the keys. Check the key id and secret on the server.', 502);
    throw new AppError(`Razorpay: ${String(data?.error?.description || `error ${res.status}`).slice(0, 200)}`, 502);
  }
  return data;
}

const id = encodeURIComponent;
const live: RazorpayGateway = {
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

let current = live;
export const razorpay = () => current;
/** Tests put a pretend Razorpay here. */
export const useGateway = (gateway: RazorpayGateway | null) => { current = gateway || live; };
