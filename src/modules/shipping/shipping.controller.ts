import type { Actor } from './types';
import { ProviderError } from './shiprocket.client';
import prisma from '../../lib/prisma';
import { gateway, mode } from './gateway';
import { get, actions, detail } from './shipment.query';
import { book, check, createReturn, edit, cancel, paperwork } from './shipment.service';
import { rates } from './provider';
import { field, mobile, requireThat } from './validation';
import { track, ingest } from './tracking.service';
import { admin, audit } from './shipping.settings';
const advance = {
  AWB_ASSIGNED: 3,
  PICKUP_SCHEDULED: 42,
  PICKED_UP: 6,
  IN_TRANSIT: 17,
  OUT_FOR_DELIVERY: 7,
  DELIVERY_FAILED: 17,
  RTO_INITIATED: 46,
  RTO_IN_TRANSIT: 10,
  CANCEL_REQUESTED: 8
};
const permission = {
  edit: 'book',
  rates: 'book',
  return: 'createReturn',
  'note-stock-return': 'noteStockReturn',
  'return-to-origin': 'returnToOrigin'
};

export async function perform(u: Actor, id: string, action: string, b: Record<string, any>) {
  const s = await get(u, id),
    allowed = await actions(u, s);
  requireThat(
    Object.prototype.hasOwnProperty.call(allowed, permission[action] || action) &&
      allowed[permission[action] || action],
    'This action is unavailable.',
    !admin(u) && u.franchiseId !== s.franchiseId ? 403 : 409
  );
  const where = { id, status: s.status, updatedAt: s.updatedAt };
  switch (action) {
    case 'book':
      await book(u, s, b);
      break;
    case 'check':
      await check(s);
      break;
    case 'rates':
      return rates(s);
    case 'edit':
      await edit(u, s, b);
      break;
    case 'remove':
      await prisma.$transaction(async (tx) => {
        await tx.shipment.delete({ where });
        await audit(tx, u, action.toUpperCase().replace(/-/g, '_'), id);
      });
      return { ok: true };
    case 'return':
      return detail(u, (await createReturn(u, s, b)).id);
    case 'cancel':
      await cancel(u, s, b);
      break;
    case 'label':
    case 'manifest':
    case 'pickup':
      try {
        await paperwork(s, action, b, u);
      } catch (e) {
        await prisma.shipment.update({
          where: { id },
          data: { lastError: e instanceof ProviderError ? e.message : 'Could not complete ' + action + '.' }
        });
        throw e;
      }
      if (mode() === 'mock' && action !== 'pickup')
        return { ...(await detail(u, id)), message: 'Test mode has no real label' };
      break;
    case 'track':
      await track([s]);
      break;
    case 'note-stock-return':
      await prisma.$transaction(async (tx) => {
        await tx.shipment.update({ where, data: { stockReturnNotedAt: new Date(), stockReturnNotedBy: u.userId } });
        await audit(tx, u, action.toUpperCase().replace(/-/g, '_'), id);
      });
      break;
    case 'reattempt':
    case 'return-to-origin': {
      const retry = action === 'reattempt';
      await gateway(s.mode).request('/ndr/' + encodeURIComponent(s.awb!) + '/action', {
        action: retry ? 're-attempt' : 'return',
        comments: field.parse(b.comments),
        deferred_date: retry ? field.parse(b.date) : undefined,
        phone: b.phone ? mobile.parse(b.phone) : undefined
      });
      await prisma.$transaction(async (tx) => {
        await tx.shipment.update({
          where,
          data: { status: retry ? 'IN_TRANSIT' : 'RTO_INITIATED', statusAt: new Date() }
        });
        await audit(tx, u, action.toUpperCase().replace(/-/g, '_'), id);
      });
      break;
    }
    case 'simulate':
      await ingest(
        s,
        { shipment_status_id: b.event === 'RTO' ? 9 : b.event === 'DELIVERY_FAILED' ? 21 : advance[s.status] },
        'MOCK',
        new Date(Math.max(Date.now(), Number(s.statusAt) + 1))
      );
      break;
    default:
      requireThat(false, 'Unknown action.', 404);
  }
  return detail(u, id);
}
