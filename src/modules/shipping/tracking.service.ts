import type { Shipment } from '@prisma/client';
import prisma from '../../lib/prisma';
import SocketService from '../../lib/socket';
import { SalesService } from '../sales/sales.service';
import { settings } from './shipping.settings';
import { gateway, mode } from './gateway';
import { advances, ist, mapped, finals } from './status-map';
import { createHash } from 'node:crypto';

export function notify(s: Shipment) {
  const { id, shipmentNumber, status, statusLabel, sourceNumber, toName, awb, receiverFranchiseId, franchiseId, ndrAttempts } =
    s;
  for (const target of new Set(
    [franchiseId, receiverFranchiseId].filter(Boolean).concat(franchiseId || receiverFranchiseId ? [] : [null])
  )) {
    try {
      SocketService.notify('shipment-updated', target, {
        id,
        shipmentNumber,
        status,
        statusLabel,
        sourceNumber,
        toName,
        awb,
        receiverFranchiseId,
        franchiseId,
        ndrAttempts
      });
    } catch {
      /* socket server may be offline */
    }
  }
}

const pendingDelivery = 'Waiting for delivery confirmation on the challan.';

async function delivered(s: Shipment) {
  if (
    s.mode !== 'live' ||
    mode() !== 'live' ||
    s.direction !== 'FORWARD' ||
    s.sourceType !== 'DELIVERY_CHALLAN' ||
    s.receiverFranchiseId ||
    !(s.customerId || s.dealerId)
  )
    return;
  const doc = await prisma.deliveryChallan.findUnique({ where: { id: s.sourceId } });
  if (
    doc?.status === 'IN_TRANSIT' &&
    !doc.franchiseId &&
    (doc.customerId || doc.dealerId) &&
    (await settings()).markChallanDelivered
  )
    await SalesService.markChallanDelivered(doc.id, {
      receivedBy: 'Courier: ' + s.courierName,
      podReference: s.awb ?? undefined
    });
  await prisma.shipment.updateMany({ where: { id: s.id, lastError: pendingDelivery }, data: { lastError: null } });
}

// A crash after storing a terminal scan removes the AWB from normal polling.
export async function retryDeliveries() {
  if (mode() !== 'live' || !(await settings()).markChallanDelivered) return;
  const recent = new Date(Date.now() - 30 * 86400000);
  const pending = await prisma.$queryRaw<Shipment[]>`
 SELECT s.* FROM "Shipment" s
 JOIN "DeliveryChallan" c ON c.id = s."sourceId"
 WHERE s.mode = 'live' AND s.direction = 'FORWARD' AND s."sourceType" = 'DELIVERY_CHALLAN'
 AND s.status = 'DELIVERED' AND s."receiverFranchiseId" IS NULL
 AND (s."customerId" IS NOT NULL OR s."dealerId" IS NOT NULL)
 AND c.status = 'IN_TRANSIT' AND c."franchiseId" IS NULL
 AND (s."deliveredAt" >= ${recent} OR s."updatedAt" >= ${recent} OR s."lastError" = ${pendingDelivery})
 `;
  for (const row of pending) {
    try {
      await delivered(row);
    } catch {
      console.warn('Could not confirm courier delivery.', row.id);
    }
  }
}

export async function ingest(s: Shipment, body: any, source: string, received = new Date()) {
  if (s.mode !== mode()) return;
  const scans = Array.isArray(body.scans) ? body.scans : [];
  const list = scans.map((a) => ({
    id: Number(a['sr-status']),
    label: a['sr-status-label'] === 'NA' ? a.activity : a['sr-status-label'] || a.activity,
    location: a.location,
    remarks: a.activity,
    time: ist(a.date, received)
  }));
  const id = Number(body.shipment_status_id);
  if (Number.isInteger(id)) {
    const matching = list.filter((i) => i.id === id).sort((a, b) => +b.time - +a.time)[0];
    const latest = source === 'TRACKING' && list.length ? new Date(Math.max(...list.map((i) => +i.time))) : null;
    const time = body.date
      ? ist(body.date, received)
      : matching?.time || latest || ist(body.current_timestamp, received);
    if (!matching || +matching.time !== +time)
      list.push({ id, label: body.shipment_status, remarks: body.undelivered_reason, time });
  }
  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Shipment" WHERE id=${s.id} FOR UPDATE`;
    let row = await tx.shipment.findUniqueOrThrow({ where: { id: s.id } });
    let changed = false;
    for (const e of list.sort((a, b) => +a.time - +b.time)) {
      const next = mapped(e.id),
        occurredAt = e.time;
      const label = e.id === 23 ? 'Partial delivery. HQ please check.' : String(e.label || next || 'Unknown status');
      const dedupeKey = createHash('sha256')
        .update(JSON.stringify([e.id, +occurredAt, e.location, label]))
        .digest('hex');
      const inserted = await tx.shipmentEvent.createMany({
        skipDuplicates: true,
        data: [
          {
            shipmentId: s.id,
            dedupeKey,
            source,
            status: next || row.status,
            providerStatusId: Number.isInteger(e.id) ? e.id : null,
            label,
            location: e.location,
            remarks: e.remarks,
            occurredAt
          }
        ]
      });
      if (!inserted.count) continue;
      const advance = advances(row, next, occurredAt);
      if (!advance && (next || finals.includes(row.status) || (row.statusAt && occurredAt <= row.statusAt))) continue;
      const confirm =
        next === 'DELIVERED' &&
        row.mode === 'live' &&
        row.direction === 'FORWARD' &&
        row.sourceType === 'DELIVERY_CHALLAN' &&
        !row.receiverFranchiseId &&
        (row.customerId || row.dealerId) &&
        (await settings(tx)).markChallanDelivered;
      row = await tx.shipment.update({
        where: { id: s.id },
        data: {
          lastError: confirm ? pendingDelivery : undefined,
          statusLabel: label,
          statusAt: next ? occurredAt : undefined,
          status: next,
          activeKey: next && finals.includes(next) && next !== 'DELIVERED' ? null : undefined,
          deliveredAt: next === 'DELIVERED' ? occurredAt : undefined,
          cancelledAt: next === 'CANCELLED' ? occurredAt : undefined,
          ndrReason:
            source === 'WEBHOOK' && e.id === id && typeof body.undelivered_reason === 'string'
              ? body.undelivered_reason
              : undefined,
          ndrAttempts:
            source === 'WEBHOOK' &&
            e.id === id &&
            /^\d+$/.test(body.delivery_attempt_count) &&
            Number(body.delivery_attempt_count) <= 2147483647
              ? Number(body.delivery_attempt_count)
              : undefined
        }
      });
      changed = true;
    }
    return { row, changed };
  });
  if (result.changed) notify(result.row);
  if (result.row.status === 'DELIVERED' && list.some((e) => e.id === 7)) await delivered(result.row);
}

export async function track(rows: Shipment[], background = rows.length > 1) {
  if (!rows.length) return;
  const r = await gateway(rows[0].mode).request('/courier/track/awbs', { awbs: rows.map((s) => s.awb) });
  for (const s of rows) {
    try {
      const t = r[s.awb!]?.tracking_data;
      if (!t) continue;
      await ingest(
        s,
        {
          scans: t.shipment_track_activities,
          shipment_status_id: t.shipment_status,
          shipment_status: t.shipment_track?.[0]?.current_status
        },
        'TRACKING'
      );
      await prisma.shipment.update({
        where: { id: s.id },
        data: { lastTrackedAt: new Date(), trackingUrl: t.track_url || undefined }
      });
    } catch (error) {
      if (!background) throw error;
      console.warn('Could not track shipment.', s.id);
    }
  }
}
