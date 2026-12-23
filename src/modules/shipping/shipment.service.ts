import type { Actor } from './types';
import type { Shipment } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import prisma from '../../lib/prisma';
import { z } from 'zod';
import { gateway, mode } from './gateway';
import { address, delivery, destination, field, parcel, requireThat } from './validation';
import { bill, document, movement, prefill } from './source.service';
import { audit, canBook, settings } from './shipping.settings';
import { assign, cancellation, cancelOrder, order, rates, ref } from './provider';
import { ProviderError, queued, reason } from './shiprocket.client';
import { ist } from './status-map';
import { notify } from './tracking.service';
const number = () =>
  'SHP-' + new Date().toISOString().slice(2, 10).replace(/-/g, '') + '-' + randomBytes(3).toString('hex').toUpperCase();
const key = (s: Pick<Shipment, 'mode' | 'direction' | 'sourceId' | 'sourceType'>) =>
  [s.mode, s.direction, s.sourceType, s.sourceId].join(':');
const conflict = 'A shipment already exists for these goods.';
// Serialize the cross-document check as well as reacquisition by FAILED rows.

async function guard(tx: any, s: any, related: any[], auto = false) {
  const locks = related.map((ref) => key({ ...s, ...ref })).sort();
  for (const lock of locks) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0))`;
  const other = await tx.shipment.findFirst({
    where: {
      mode: s.mode,
      direction: s.direction,
      OR: related,
      id: s.id ? { not: s.id } : undefined,
      activeKey: auto ? undefined : { not: null }
    }
  });
  requireThat(!other, conflict, 409);
}

function pickup(p: any) {
  return { ...delivery.parse({ ...p, name: p.contactName }), nickname: p.nickname };
}

export async function draft(u: Actor, b: Record<string, any>, auto = false) {
  return prisma.$transaction(async (tx) => {
    const { data: f, owner, receiver, d, related } = await prefill(u, b.sourceType, b.sourceId, tx);
    const p = f.pickupLocations.find((i) => i.id === (auto ? f.pickupLocationId : b.pickupLocationId));
    const a = delivery.safeParse(auto ? f.delivery : b.delivery),
      box = parcel.safeParse(auto ? f.parcel : b.parcel);
    const error = !p
      ? 'Choose a pickup location.'
      : !a.success
        ? 'Complete the delivery address and phone.'
        : !box.success
          ? 'Enter the packed weight and dimensions.'
          : null;
    if (auto) requireThat(!owner || (await settings(tx)).allowFranchiseBooking, 'Branch booking is disabled.', 403);
    if (!auto) {
      if (!a.success) throw a.error;
      if (!box.success) throw box.error;
      requireThat(p, 'Choose a pickup location.');
    }
    const s = { mode: mode(), direction: 'FORWARD', sourceType: b.sourceType, sourceId: b.sourceId };
    await guard(tx, s, related, auto);
    const row = await tx.shipment.create({
      data: {
        ...s,
        shipmentNumber: number(),
        sourceNumber: f.source.number,
        activeKey: key(s),
        franchiseId: owner,
        receiverFranchiseId: receiver,
        customerId: d.customerId,
        dealerId: d.dealerId,
        pickupLocationId: p?.id,
        pickupSnapshot: p ? pickup(p) : {},
        ...destination(a.data || f.delivery),
        items: f.items,
        declaredValue: f.declaredValue,
        ...(box.data || { weightGrams: 0, lengthCm: 0, breadthCm: 0, heightCm: 0 }),
        ewbNumber: f.ewb.number,
        createdBy: u.userId,
        bookingMode: auto ? 'AUTO' : 'MANUAL',
        lastError: auto ? f.warnings[0] || error || f.ewb.message || null : null
      }
    });
    await audit(tx, u, 'DRAFT', row.id);
    return row;
  });
}

export async function createReturn(u: Actor, s: Shipment, b: Record<string, any>) {
  const requested = z
    .array(z.object({ productId: field, quantity: z.number().positive() }))
    .min(1)
    .parse(b.items);
  const remaining = new Map(requested.map((i) => [i.productId, i.quantity]));
  requireThat(remaining.size === requested.length, 'Combine quantities for each product.');
  const items: any[] = [];
  for (const i of s.items as any[]) {
    const count = remaining.get(i.productId) || 0,
      quantity = Math.min(count, i.quantity);
    if (quantity) {
      items.push({ ...i, quantity });
      remaining.set(i.productId, count - quantity);
    }
  }
  requireThat(![...remaining.values()].some(Boolean), 'Check return quantities.');
  const data = { mode: s.mode, direction: 'RETURN', sourceType: s.sourceType, sourceId: s.sourceId };
  return prisma.$transaction(async (tx) => {
    await guard(tx, data, [{ sourceType: s.sourceType, sourceId: s.sourceId }]);
    const row = await tx.shipment.create({
      data: {
        ...data,
        activeKey: key(data),
        shipmentNumber: number(),
        sourceNumber: s.sourceNumber,
        parentShipmentId: s.id,
        franchiseId: s.franchiseId,
        customerId: s.customerId,
        dealerId: s.dealerId,
        pickupSnapshot: address(s),
        ...destination(s.pickupSnapshot),
        items,
        ...parcel.parse(b.parcel),
        declaredValue: items.reduce((n, i) => n + i.rate * i.quantity, 0),
        createdBy: u.userId
      }
    });
    const reason = field.parse(b.reason);
    await tx.shipmentEvent.create({
      data: {
        shipmentId: row.id,
        status: 'DRAFT',
        label: 'Return requested',
        remarks: reason,
        source: 'USER',
        occurredAt: new Date(),
        dedupeKey: 'return',
        createdBy: u.userId
      }
    });
    await audit(tx, u, 'RETURN', row.id, { reason });
    return row;
  });
}

export async function eway(s: Shipment) {
  const d = await document(prisma, s.sourceType, s.sourceId);
  const e = await bill(prisma, (await movement(prisma, s.sourceType, d)).bills, s.declaredValue);
  requireThat(!e.message, e.message || '', 409);
  return e.number;
}
const version = (s: Shipment) => ({ id: s.id, status: s.status, updatedAt: s.updatedAt });

export async function edit(u: Actor, s: Shipment, b: Record<string, any>) {
  let place = {};
  if (s.direction === 'FORWARD') {
    const { data } = await prefill(u, s.sourceType, s.sourceId);
    const p = data.pickupLocations.find((p) => p.id === (b.pickupLocationId ?? s.pickupLocationId));
    requireThat(p, 'Choose a pickup location.');
    place = { pickupLocationId: p.id, pickupSnapshot: pickup(p) };
  } else requireThat(!b.pickupLocationId, 'Returns are picked up from the buyer.');
  const data = {
    ...place,
    ...destination(delivery.parse({ ...address(s), ...b.delivery })),
    ...parcel.parse(b.parcel ?? s),
    updatedBy: u.userId,
    lastError: null
  };
  if (s.providerOrderId) {
    const claim = await prisma.shipment.update({
      where: version(s),
      data: { status: 'PROCESSING', processingAt: new Date(), pendingAction: 'CANCEL_OLD_ORDER' }
    });
    await cancelOrder(s);
    return prisma.shipment.update({
      where: version(claim),
      data: {
        ...data,
        status: 'FAILED',
        processingAt: null,
        pendingAction: null,
        providerOrderId: null,
        providerShipmentId: null,
        shipmentNumber: number()
      }
    });
  }
  return prisma.shipment.update({ where: version(s), data });
}

async function claimed(u: Actor, s: Shipment, b: Record<string, any>) {
  requireThat(
    ['DRAFT', 'FAILED'].includes(s.status) && !s.awb && s.mode === mode(),
    'Already booked or awaiting a check.',
    409
  );
  const cfg = await settings();
  requireThat(canBook(u, cfg), 'Booking is disabled.', 403);
  const box = parcel.parse(s);
  delivery.parse(address(s));
  const quote = (await rates(s)).couriers.find((c) => c.courierId === b.courierId);
  requireThat(quote, 'Choose an available courier.', 409);
  requireThat(Number.isFinite(b.confirmedCharge) && b.confirmedCharge >= 0, 'Confirm the delivery charge.');
  requireThat(quote.rate <= b.confirmedCharge + 1, 'Rate changed. Confirm the new charge of ₹' + quote.rate, 409);
  if (s.bookingMode === 'AUTO' && u.userId === 'system')
    requireThat(
      cfg.autoBooking &&
        (!s.franchiseId || cfg.allowFranchiseBooking) &&
        quote.rate <= cfg.maxAutoCharge &&
        box.weightGrams <= cfg.maxAutoWeightGrams,
      'Automatic booking limit exceeded.',
      409
    );
  return prisma.$transaction(async (tx) => {
    // Lock and claim this version before any paid request can run.
    await tx.$queryRaw`SELECT id FROM "Shipment" WHERE id=${s.id} FOR UPDATE`;
    const { data, related, owner, receiver, d } = await prefill(
      u,
      s.sourceType,
      s.sourceId,
      tx,
      s.direction === 'RETURN'
    );
    requireThat(owner === s.franchiseId, 'Dispatch location has changed.', 409);
    if (s.direction === 'FORWARD') {
      if (s.bookingMode === 'AUTO' && u.userId === 'system')
        requireThat(!data.warnings.length, data.warnings[0] || 'Check dispatch details.', 409);
      const p = data.pickupLocations.find((p) => p.id === s.pickupLocationId);
      requireThat(
        p && p.nickname === (s.pickupSnapshot as any).nickname && p.pincode === (s.pickupSnapshot as any).pincode,
        'Check the pickup location.',
        409
      );
      const lines = (items) =>
        items
          .map((i) => JSON.stringify([i.productId, i.quantity, i.rate]))
          .sort()
          .join('|');
      requireThat(
        receiver === s.receiverFranchiseId &&
          (d.customerId || null) === s.customerId &&
          (d.dealerId || null) === s.dealerId &&
          lines(data.items) === lines(s.items),
        'Document changed. Create a new shipment.',
        409
      );
      requireThat(data.declaredValue === s.declaredValue, 'Document value changed. Create a new shipment.', 409);
    }
    requireThat(s.declaredValue < 50000 || data.ewb.number, 'Generate a valid e-way bill before booking.', 409);
    await guard(tx, s, related);
    const row = await tx.shipment.update({
      where: version(s),
      data: {
        status: 'PROCESSING',
        processingAt: new Date(),
        activeKey: key(s),
        lastError: null,
        courierId: quote.courierId,
        courierName: quote.name,
        quotedCharge: quote.rate,
        etd: quote.etd,
        bookedBy: u.userId,
        ewbNumber: data.ewb.number
      }
    });
    await audit(tx, u, 'BOOK', s.id, { courierId: quote.courierId, rate: quote.rate });
    return row;
  });
}

/** Adds what we did ourselves to the shipment's timeline. Never fails the booking. */
async function log(shipmentId: string, status: string, label: string, remarks?: string | null, createdBy?: string | null) {
  await prisma.shipmentEvent
    .create({
      data: {
        shipmentId,
        status,
        label,
        remarks,
        createdBy,
        source: 'USER',
        occurredAt: new Date(),
        dedupeKey: 'user:' + randomBytes(8).toString('hex')
      }
    })
    .catch(() => console.warn('Could not write the shipment timeline.', shipmentId));
}

async function saveAwb(s: Shipment, a: any) {
  const scheduled = !!a.pickupDate;
  const row = await prisma.shipment.update({
    where: version(s),
    data: {
      awb: String(a.awb),
      courierName: a.courierName || s.courierName,
      // The reply holds only the freight, so never record less than the confirmed total.
      chargedAmount: a.chargedAmount == null ? null : Math.max(a.chargedAmount, s.quotedCharge ?? 0),
      statusAt: scheduled ? new Date() : null,
      status: scheduled ? 'PICKUP_SCHEDULED' : 'AWB_ASSIGNED',
      pickupScheduledAt: scheduled ? ist(a.pickupDate) : null,
      processingAt: null,
      lastError: null
    }
  });
  await log(row.id, 'AWB_ASSIGNED', 'Courier booked', [row.courierName, row.awb].join(' '), row.bookedBy);
  notify(row);
  return row;
}

async function failed(s: Shipment, uncertain: boolean, message: string) {
  const updated = await prisma.shipment.updateMany({
    where: version(s),
    data: {
      status: uncertain ? 'NEEDS_CHECK' : 'FAILED',
      processingAt: uncertain ? undefined : null,
      activeKey: uncertain ? undefined : null,
      lastError: message
    }
  });
  if (updated.count) notify({ ...s, status: uncertain ? 'NEEDS_CHECK' : 'FAILED' });
}

export async function book(u: Actor, s: Shipment, b: Record<string, any>) {
  let row = await claimed(u, s, b);
  let result: any;
  try {
    if (!row.providerShipmentId) {
      const o = await order(row);
      row = await prisma.shipment.update({
        where: version(row),
        data: { processingAt: new Date(), providerOrderId: o.providerOrderId, providerShipmentId: o.providerShipmentId }
      });
      if (o.awb) result = o;
    }
    if (!result) result = await assign(row);
  } catch (e) {
    const certain = e instanceof ProviderError && !e.uncertain;
    await failed(
      row,
      !certain,
      e instanceof ProviderError ? e.message : 'Check the courier order before trying again.'
    );
    return;
  }
  // Never turn a persistence failure after assignment into a retryable refusal.
  await finishBooking(row, result);
}

async function finishBooking(s: Shipment, result: any) {
  const saved = await saveAwb(s, result);
  const cfg = await settings();
  for (const action of [cfg.autoLabel && 'label', cfg.autoPickup && !saved.pickupScheduledAt && 'pickup']) {
    if (action)
      try {
        await paperwork(saved, action, {});
      } catch (error) {
        await prisma.shipment.update({
          where: { id: s.id },
          data: {
            lastError:
              error instanceof ProviderError ? error.message : 'Could not complete ' + action + '. Try it separately.'
          }
        });
      }
  }
}

export async function check(s: Shipment) {
  if (s.pendingAction === 'CANCEL_OLD_ORDER') {
    await cancelOrder(s);
    return prisma.shipment.update({
      where: version(s),
      data: {
        status: 'FAILED',
        processingAt: null,
        pendingAction: null,
        providerOrderId: null,
        providerShipmentId: null,
        shipmentNumber: number(),
        lastError: 'Old order cancelled. Review changes.'
      }
    });
  }
  if (!s.providerShipmentId) {
    const attemptedAt = s.processingAt ?? s.updatedAt;
    // Claim recovery so only one request can replay the idempotent order creation.
    s = await prisma.shipment.update({ where: version(s), data: { status: 'PROCESSING', processingAt: new Date() } });
    let o;
    try {
      o = await order(s);
    } catch (error) {
      await failed(s, true, 'Order could not be verified. Check again.');
      throw error;
    }
    s = await prisma.shipment.update({
      where: version(s),
      data: {
        status: 'NEEDS_CHECK',
        processingAt: attemptedAt,
        providerOrderId: o.providerOrderId,
        providerShipmentId: o.providerShipmentId
      }
    });
    if (o.awb) return finishBooking(s, o);
  }
  const { data } = await gateway(s.mode).request('/shipments/' + s.providerShipmentId);
  requireThat(
    data &&
      (data.awb === null || typeof data.awb === 'string' || typeof data.awb === 'number') &&
      (!data.id || String(data.id) === s.providerShipmentId),
    'Could not verify AWB.',
    409
  );
  if (data.order_id && s.providerOrderId)
    requireThat(String(data.order_id) === s.providerOrderId, 'Courier order does not match.', 409);
  if (data.awb)
    return finishBooking(s, { awb: data.awb, courierName: data.courier_name, pickupDate: data.pickup_scheduled_date });
  requireThat(data.awb === null || data.awb === '', 'Could not verify AWB.', 409);
  // A newly assigned AWB can take time to appear in the shipment lookup.
  requireThat(Date.now() - Number(s.processingAt ?? s.updatedAt) >= 120000, 'Wait 2 minutes, then check again.', 409);
  await failed(s, false, 'No AWB found. You may retry.');
}

export async function paperwork(
  s: Shipment,
  action: string,
  b: Record<string, any>,
  actor: Actor = { userId: 'system', role: 'SUPER_ADMIN' }
) {
  const g = gateway(s.mode),
    shipment_id = [ref(s)];
  if (action === 'pickup') {
    const ewb = await eway(s);
    const r = await g.request('/courier/generate/pickup', {
      shipment_id,
      pickup_date: b.date ? [b.date] : undefined,
      eway_bill_number: ewb || undefined
    });
    requireThat(
      r.queued ||
        queued(reason(r)) ||
        (r.pickup_status === 1 && (s.mode === 'mock' || r.response?.pickup_scheduled_date)),
      'Pickup was not confirmed.',
      409
    );
    const row = await prisma.$transaction(async (tx) => {
      const updated = await tx.shipment.update({
        where: { id: s.id, status: 'AWB_ASSIGNED' },
        data: {
          status: 'PICKUP_SCHEDULED',
          statusAt: new Date(),
          pickupScheduledAt: ist(r.response?.pickup_scheduled_date),
          pickupToken: r.response?.pickup_token_number,
          ewbNumber: ewb
        }
      });
      await audit(tx, actor, 'PICKUP', s.id);
      return updated;
    });
    await log(row.id, 'PICKUP_SCHEDULED', 'Pickup requested', null, actor.userId);
    notify(row);
  } else {
    const label = action === 'label';
    const r = await g.request(label ? '/courier/generate/label' : '/manifests/generate', { shipment_id });
    requireThat(
      label ? r.label_created === 1 && (s.mode === 'mock' || r.label_url) : r.status === 1,
      'Document could not be generated.',
      409
    );
    await prisma.shipment.update({
      where: { id: s.id },
      data: label ? { labelUrl: r.label_url || null } : { manifestUrl: r.manifest_url || null }
    });
  }
}

export async function cancel(u: Actor, s: Shipment, b: Record<string, any>) {
  const cancelReason = field.parse(b.reason);
  const pending = !!(s.awb || s.providerOrderId);
  const row = await prisma.$transaction(async (tx) => {
    const row = await tx.shipment.update({
      where: version(s),
      data: {
        status: pending ? 'CANCEL_REQUESTED' : 'CANCELLED',
        statusAt: new Date(),
        lastError: null,
        cancelReason,
        cancelledBy: u.userId,
        cancelledAt: pending ? null : new Date(),
        activeKey: pending ? undefined : null
      }
    });
    await audit(tx, u, 'CANCEL', s.id, { cancelReason });
    return row;
  });
  await log(row.id, row.status, pending ? 'Cancellation requested' : 'Cancelled', cancelReason, u.userId);
  if (!pending) return notify(row);
  let done;
  try {
    done = await cancellation(s);
  } catch (error) {
    const refused = error instanceof ProviderError && !error.uncertain;
    const lastError = error instanceof ProviderError ? error.message : 'Check cancellation with the courier.';
    // Preserve the reservation while the cancellation outcome is unknown.
    const restore = refused
      ? { status: s.status, statusAt: s.statusAt, cancelReason: s.cancelReason, cancelledBy: s.cancelledBy }
      : {};
    await prisma.shipment.updateMany({ where: version(row), data: { ...restore, lastError } });
    requireThat(!refused, lastError, 409);
    return;
  }
  notify(
    done
      ? await prisma.shipment.update({
          where: version(row),
          data: { status: 'CANCELLED', activeKey: null, cancelledAt: new Date() }
        })
      : row
  );
}
