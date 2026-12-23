import type { Shipment } from '@prisma/client';
import prisma from '../../lib/prisma';
import { mode } from './gateway';
import { autoBook } from './auto-booking';
import { processWebhook } from './webhook';
import { track, retryDeliveries } from './tracking.service';
import { finals } from './status-map';
export const stale = () => new Date(Date.now() - 300000);

export async function recover() {
  if (mode() === 'off') return;
  await prisma.shipment.updateMany({
    where: { mode: mode(), status: 'PROCESSING', processingAt: { lt: stale() } },
    data: { status: 'NEEDS_CHECK' }
  });
}

export async function retryWebhooks() {
  if (mode() === 'off') return;
  await recover();
  const events = await prisma.shippingWebhookEvent.findMany({
    where: { processedAt: null, bodyHash: { startsWith: mode() + ':' } },
    orderBy: [{ attempts: 'asc' }, { receivedAt: 'asc' }],
    take: 100
  });
  for (const e of events) await processWebhook(e.id);
  await retryDeliveries();
}

export async function trackOpen() {
  if (mode() !== 'live') return;
  await retryDeliveries();
  const rows = await prisma.shipment.findMany({
    where: { mode: 'live', awb: { not: null }, status: { notIn: finals } }
  });
  await trackBatches(rows);
}
export async function trackBatches(rows: Shipment[]) {
  for (let i = 0; i < rows.length; i += 50)
    try {
      await track(rows.slice(i, i + 50), true);
    } catch {
      console.warn('Could not track courier batch.', i);
    }
}

export function startShippingJobs() {
  for (const job of [retryWebhooks, autoBook, trackOpen]) {
    let busy = false;
    setInterval(
      async () => {
        if (busy || mode() === 'off') return;
        busy = true;
        try {
          await job();
        } catch {
          console.warn('Shipping job could not finish.');
        } finally {
          busy = false;
        }
      },
      job === trackOpen ? 900000 : 60000
    ).unref();
  }
}
