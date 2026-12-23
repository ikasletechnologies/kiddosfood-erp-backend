import type { Actor } from './types';
import type { Shipment } from '@prisma/client';
import prisma from '../../lib/prisma';
import { admin, canBook, settings } from './shipping.settings';
import { history, mode } from './gateway';
import { paging } from './product-size.service';
import { requireThat } from './validation';
import { document, eligible } from './source.service';
import { finals } from './status-map';
import { recover, stale } from './shipping.jobs';

function scope(u: Actor, q: Record<string, any> = {}) {
  const id = admin(u) ? q.franchiseId : u.franchiseId;
  return {
    mode: history(),
    ...(id === 'hq' ? { franchiseId: null } : id ? { OR: [{ franchiseId: id }, { receiverFranchiseId: id }] } : {})
  };
}

function groups() {
  const status = (...values: string[]) => ({ status: { in: values } });
  return {
    total: {},
    draft: status('DRAFT'),
    needsAttention: {
      OR: [
        status('NEEDS_CHECK', 'FAILED', 'LOST', 'DAMAGED', 'DELIVERY_FAILED'),
        { status: 'PROCESSING', processingAt: { lt: stale() } },
        { status: 'RTO_DELIVERED', stockReturnNotedAt: null }
      ]
    },
    booked: status('AWB_ASSIGNED'),
    pickupPending: status('PICKUP_SCHEDULED'),
    inTransit: status('PICKED_UP', 'IN_TRANSIT'),
    outForDelivery: status('OUT_FOR_DELIVERY'),
    delivered: status('DELIVERED'),
    deliveryFailed: status('DELIVERY_FAILED'),
    rto: { status: { startsWith: 'RTO_' } },
    cancelled: status('CANCEL_REQUESTED', 'CANCELLED')
  };
}

export async function stats(u: Actor, q: Record<string, any>) {
  return Object.fromEntries(
    await Promise.all(
      Object.entries(groups()).map(async ([k, v]) => [
        k,
        await prisma.shipment.count({ where: { AND: [scope(u, q), v] } })
      ])
    )
  );
}

export async function present(u: Actor, rows: Shipment[]) {
  const branches = await prisma.franchise.findMany({
    where: { id: { in: rows.flatMap((r) => [r.franchiseId, r.receiverFranchiseId]).filter((id) => id !== null) } },
    select: { id: true, name: true }
  });
  const name = (id) => branches.find((b) => b.id === id)?.name ?? null;
  return rows.map(({ activeKey: _key, pendingAction: _action, quotedCharge, chargedAmount, lastError, ...s }) => {
    return {
      ...s,
      ...(admin(u) || s.franchiseId === u.franchiseId ? { quotedCharge, chargedAmount, lastError } : {}),
      source: { number: s.sourceNumber },
      franchiseName: name(s.franchiseId),
      receiverFranchiseName: name(s.receiverFranchiseId),
      isTest: s.mode === 'mock'
    };
  });
}

export async function list(u: Actor, q: Record<string, any>) {
  await recover();
  const { page, pageSize, skip, take } = paging(q);
  const filters = ['status', 'direction', 'pickupLocationId', 'sourceType', 'sourceId']
    .filter((k) => q[k])
    .map((k) => ({ [k]: String(q[k]) }));
  if (q.search)
    filters.push({
      OR: ['shipmentNumber', 'sourceNumber', 'awb', 'toName', 'toPhone', 'courierName'].map((k) => ({
        [k]: { contains: String(q.search), mode: 'insensitive' }
      }))
    } as any);
  const where = { AND: [scope(u, q), groups()[q.group] || {}, ...filters] };
  return {
    items: await present(u, await prisma.shipment.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take })),
    total: await prisma.shipment.count({ where }),
    page,
    pageSize
  };
}

export async function get(u: Actor, id: string) {
  await recover();
  const s = await prisma.shipment.findFirst({ where: { ...scope(u), id } });
  requireThat(s, 'Shipment not found.', 404);
  return s;
}

export async function actions(u: Actor, s: Shipment) {
  const own = admin(u) || u.franchiseId === s.franchiseId;
  const act = own && canBook(u, await settings()),
    awb = !!s.awb,
    open = !finals.includes(s.status);
  const pending = act && !awb && ['DRAFT', 'FAILED'].includes(s.status),
    ndr = act && s.status === 'DELIVERY_FAILED';
  return {
    book: pending,
    check: act && s.status === 'NEEDS_CHECK',
    label: mode() !== 'off' && awb,
    pickup: act && s.status === 'AWB_ASSIGNED',
    manifest: act && awb && open,
    track: mode() !== 'off' && awb,
    cancel:
      act &&
      (['DRAFT', 'FAILED', 'AWB_ASSIGNED', 'PICKUP_SCHEDULED'].includes(s.status) || s.status === 'CANCEL_REQUESTED'),
    reattempt: ndr,
    returnToOrigin: ndr,
    createReturn:
      act &&
      s.status === 'DELIVERED' &&
      s.direction === 'FORWARD' &&
      !s.receiverFranchiseId &&
      !!(s.customerId || s.dealerId),
    noteStockReturn: act && s.status === 'RTO_DELIVERED' && !s.stockReturnNotedAt,
    simulate: act && mode() === 'mock' && awb && open,
    remove: pending && s.status === 'DRAFT' && !s.providerOrderId
  };
}

export async function detail(u: Actor, id: string) {
  const s = await get(u, id);
  const sourceStatus = (await document(prisma, s.sourceType, s.sourceId))?.status ?? null;
  return {
    ...(await present(u, [s]))[0],
    events: await prisma.shipmentEvent.findMany({ where: { shipmentId: id }, orderBy: { occurredAt: 'desc' } }),
    returns: await prisma.shipment.findMany({
      where: { ...scope(u), parentShipmentId: id },
      select: { id: true, shipmentNumber: true, status: true, awb: true }
    }),
    actions: await actions(u, s),
    sourceStatus,
    sourceWarning:
      s.direction === 'FORWARD' && !eligible(s.sourceType, sourceStatus)
        ? 'Document is no longer open for shipping.'
        : null
  };
}
