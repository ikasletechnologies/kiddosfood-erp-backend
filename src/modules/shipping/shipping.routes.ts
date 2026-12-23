import type { Actor } from './types';
import { Router } from 'express';
import { ZodError } from 'zod';
import { AppError } from '../../middleware/error.middleware';
import { authenticate, authorizeRole } from '../../middleware/rbac.middleware';
import { mode } from './gateway';
import { admin, canBook, configure, settings, testConnection } from './shipping.settings';
import { location, locations, register, saveLocation } from './pickup-location.service';
import { saveSizes, sizes } from './product-size.service';
import { prefill, sources } from './source.service';
import { list, stats, detail } from './shipment.query';
import { rates } from './provider';
import { draft } from './shipment.service';
import { perform } from './shipping.controller';
import { parcel, requireThat } from './validation';
import { statuses } from './status-map';
const router = Router();
router.use(authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']));

function fieldName(key: string) {
  const labels: Record<string, string> = {
    pincode: 'PIN code',
    deliveryPincode: 'delivery PIN code',
    contactName: 'contact name',
    weightGrams: 'weight',
    lengthCm: 'length',
    breadthCm: 'breadth',
    heightCm: 'height'
  };
  return labels[key] || key.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
}

function handle(fn: (u: Actor, b: Record<string, any>, p: any) => any, access = 'read', code = 200) {
  return async (req, res, next) => {
    try {
      const u = req.user;
      requireThat(admin(u) || u.franchiseId, 'Branch is missing.', 403);
      if (access === 'manage') requireThat(admin(u), 'HQ access required.', 403);
      if (access === 'book') requireThat(canBook(u, await settings()), 'Booking is disabled.', 403);
      if (req.method !== 'GET')
        requireThat(mode() !== 'off' || req.path.startsWith('/settings'), 'Shipping is off.', 409);
      res.status(code).json(await fn(u, req.method === 'GET' ? req.query : req.body || {}, req.params));
    } catch (e: any) {
      if (e instanceof ZodError) {
        const names = e.issues.map((issue) => fieldName(String(issue.path.at(-1) || ''))).filter(Boolean);
        const fields = [...new Set(names)].join(', ') || 'the shipment details';
        return next(new AppError('Check ' + fields + '.'));
      }
      if (['P2002', 'P2025', 'P2034'].includes(e.code))
        return next(new AppError('Record already exists or changed. Refresh and try again.', 409));
      next(e);
    }
  };
}
router.get(
  '/meta',
  handle(async (u) => {
    const cfg = await settings();
    return {
      mode: mode(),
      canBook: canBook(u, cfg),
      canManage: admin(u),
      statuses: statuses.map((id) => ({ id, label: id.replace(/_/g, ' ') })),
      settings: {
        fallbackEmail: admin(u) ? cfg.fallbackEmail : undefined,
        autoBooking: cfg.autoBooking,
        courierRule: cfg.courierRule
      }
    };
  })
);
router.get(
  '/settings',
  handle((u) => configure(u), 'manage')
);
router.put('/settings', handle(configure, 'manage'));
router.post('/settings/test', handle(testConnection, 'manage'));
router.get(
  '/sizes',
  handle((u, q) => sizes(q))
);
router.put('/sizes', handle(saveSizes, 'manage'));
router.get('/pickup-locations', handle(locations));
router.post(
  '/pickup-locations',
  handle((u, b) => saveLocation(u, b), 'manage', 201)
);
router.patch(
  '/pickup-locations/:id',
  handle((u, b, p) => saveLocation(u, b, p.id), 'manage')
);
router.post(
  '/pickup-locations/sync',
  handle((u) => register(u), 'manage')
);
router.post(
  '/pickup-locations/:id/register',
  handle((u, b, p) => register(u, p.id), 'manage')
);
router.get('/sources', handle(sources));
router.get(
  '/prefill',
  handle(async (u, q) => (await prefill(u, q.sourceType, q.sourceId)).data)
);
router.post(
  '/rates',
  handle(
    async (u, b) =>
      rates({
        ...parcel.parse(b),
        declaredValue: b.declaredValue,
        mode: mode(),
        direction: 'FORWARD',
        pickupSnapshot: { pincode: (await location(u, b.pickupLocationId)).pincode },
        toPincode: b.deliveryPincode
      }),
    'book'
  )
);
router.get('/stats', handle(stats));
router.get('/shipments', handle(list));
router.post(
  '/shipments',
  handle(async (u, b) => detail(u, (await draft(u, b)).id), 'book', 201)
);
router.get(
  '/shipments/:id',
  handle((u, b, p) => detail(u, p.id))
);
router.patch(
  '/shipments/:id',
  handle((u, b, p) => perform(u, p.id, 'edit', b), 'book')
);
router.delete(
  '/shipments/:id',
  handle((u, b, p) => perform(u, p.id, 'remove', b), 'book')
);
for (const action of [
  'book',
  'check',
  'rates',
  'label',
  'manifest',
  'pickup',
  'cancel',
  'track',
  'reattempt',
  'return-to-origin',
  'note-stock-return',
  'simulate',
  'return'
]) {
  router.post(
    '/shipments/:id/' + action,
    handle(
      (u, b, p) => perform(u, p.id, action, b),
      ['track', 'label'].includes(action) ? 'read' : 'book',
      action === 'return' ? 201 : 200
    )
  );
}
export default router;
