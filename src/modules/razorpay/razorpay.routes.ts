import { NextFunction, Request, Response, Router } from 'express';
import { authenticate, authorizeRole } from '../../middleware/rbac.middleware';
import { OnlinePaymentService } from './online-payment.service';
import { connectBranchRazorpay, disconnectBranchRazorpay, keysOf, listBranchRazorpay } from './branch-razorpay';
import { validWebhookSignature } from './razorpay.client';

const router = Router();
const run = (fn: (req: Request, user: any) => Promise<unknown> | unknown) => async (req: Request, res: Response, next: NextFunction) => {
  try { res.json(await fn(req, (req as any).user)); } catch (e) { next(e); }
};
router.use(authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']));
router.get('/config', run((req, user) => OnlinePaymentService.config(user, req.query.collect === '1')));
router.get('/branches', run((_req, user) => listBranchRazorpay(user)));
router.put('/branches', run((req, user) => connectBranchRazorpay(user, req.body || {})));
router.delete('/branches', run((req, user) => disconnectBranchRazorpay(user, req.query.franchiseId)));
router.get('/', run((req, user) => OnlinePaymentService.list(user, req.query)));
router.post('/', run((req, user) => OnlinePaymentService.start(user, req.body || {})));
router.post('/:id/confirm', run((req, user) => OnlinePaymentService.confirm(user, req.params.id, req.body || {})));
router.post('/:id/refresh', run((req, user) => OnlinePaymentService.refresh(user, req.params.id)));
router.post('/:id/refund', run((req, user) => OnlinePaymentService.refund(user, req.params.id)));
export default router;

/** Razorpay's own message: HQ's account, or a branch's when the URL names it. Signed over the exact bytes, so it needs the raw body. */
export async function razorpayWebhook(req: Request, res: Response) {
  const collectorId = req.params.franchiseId || null;
  const keys = await keysOf(collectorId).catch(() => null);
  if (!keys?.webhookSecret) return res.status(503).json({ error: 'Webhook is not configured.' });
  const raw = req.body;
  if (!Buffer.isBuffer(raw) || !validWebhookSignature(keys, raw, req.get('x-razorpay-signature'))) return res.status(400).json({ error: 'Invalid signature.' });
  let event: any;
  try { event = JSON.parse(raw.toString('utf8')); } catch { return res.status(400).json({ error: 'Invalid message.' }); }
  try {
    res.json({ ok: true, handled: await OnlinePaymentService.fromWebhook(event, collectorId) });
  } catch (error: any) {
    // Not a 2xx: Razorpay sends it again later.
    console.error('[razorpay] webhook failed:', error?.message);
    res.status(500).json({ error: 'Temporary failure' });
  }
}
