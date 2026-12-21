import { NextFunction, Request, Response, Router } from 'express';
import { authenticate, authorizeRole } from '../../middleware/rbac.middleware';
import { AppError } from '../../middleware/error.middleware';
import { PaymentValidationError } from '../../utils/errors';
import { OnlineOrderService } from './online-order.service';
import { canReceiveFromStore, isFromStore } from './store-link';

const answer = (work: (req: Request) => Promise<unknown>) => async (req: Request, res: Response, next: NextFunction) => {
  try { res.json(await work(req)); } catch (error: any) {
    if (error instanceof AppError || error instanceof PaymentValidationError) return res.status(error.statusCode).json({ error: error.message });
    if (/Insufficient|Not enough usable stock|Invalid|Cannot/i.test(error?.message || '') && !error?.code) return res.status(400).json({ error: error.message });
    next(error);
  }
};

/** Messages from the online store: no login, every message is signed (see store-link). */
export const storeEvents = Router();
storeEvents.post('/events', (req, res, next) => {
  if (!canReceiveFromStore()) return res.status(503).json({ error: 'The online store is not connected.' });
  if (!isFromStore(req.headers['x-kiddos-timestamp'], req.headers['x-kiddos-signature'], (req as any).rawBody || '')) return res.status(401).json({ error: 'Invalid signature.' });
  next();
}, answer(async req => {
  const { event } = req.body || {};
  if (event === 'PING') return { ok: true };
  if (event === 'ORDER') {
    const { order, created } = await OnlineOrderService.receive(req.body.order);
    return { ok: true, id: order.id, created };
  }
  if (event === 'CANCEL') {
    const order = await OnlineOrderService.cancelledByStore(req.body.orderId);
    return { ok: true, id: order.id, status: order.status };
  }
  throw new AppError('Unknown event.', 400);
}));

/** Online orders ship from HQ, so only HQ works on them. */
const router = Router();
router.use(authenticate, authorizeRole(['SUPER_ADMIN']));
const id = (req: Request) => String(req.params.id);
const user = (req: Request) => (req as any).user;
router.get('/', answer(req => OnlineOrderService.list(req.query as any)));
router.get('/dashboard', answer(() => OnlineOrderService.websiteDashboard()));
router.get('/unseen', answer(() => OnlineOrderService.unseen()));
router.post('/seen', answer(req => OnlineOrderService.markSeen(req.body?.ids)));
router.post('/sync-stock', answer(() => OnlineOrderService.syncStock(true)));
router.post('/:id/recheck', answer(req => OnlineOrderService.recheck(id(req), user(req))));
router.post('/:id/pack', answer(req => OnlineOrderService.pack(id(req), user(req))));
router.post('/:id/ship', answer(req => OnlineOrderService.ship(id(req), req.body || {}, user(req))));
router.post('/:id/deliver', answer(req => OnlineOrderService.deliver(id(req), user(req))));
router.post('/:id/cancel', answer(req => OnlineOrderService.cancel(id(req), user(req))));
export default router;
