import type { Request, Response, NextFunction } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import prisma from '../../lib/prisma';
import { mode } from './gateway';
import { ingest } from './tracking.service';
import { requireThat } from './validation';
const hash = (s: string) => createHash('sha256').update(s).digest();

export async function processWebhook(id: string) {
  const e = await prisma.shippingWebhookEvent.findUniqueOrThrow({ where: { id } });
  if (e.processedAt || !e.bodyHash.startsWith(mode() + ':')) return;
  try {
    const s =
      e.awb && e.awb !== '123456' && e.bodyHash.startsWith(mode() + ':')
        ? await prisma.shipment.findFirst({ where: { awb: e.awb, mode: mode() } })
        : null;
    if (s) await ingest(s, e.payload, 'WEBHOOK', e.receivedAt);
    await prisma.shippingWebhookEvent.update({
      where: { id },
      data: { status: s ? 'PROCESSED' : 'IGNORED', attempts: { increment: 1 }, processedAt: new Date(), error: null }
    });
  } catch {
    await prisma.shippingWebhookEvent.updateMany({
      where: { id, processedAt: null },
      data: { status: 'FAILED', attempts: { increment: 1 }, error: 'Could not apply update.' }
    });
  }
}

export async function webhook(req: Request, res: Response, next: NextFunction) {
  try {
    const token = process.env.SHIPROCKET_WEBHOOK_TOKEN;
    requireThat(token, 'Webhook is not configured.', 503);
    requireThat(timingSafeEqual(hash(token), hash(req.get('x-api-key') || '')), 'Invalid webhook key.', 401);
    const payload = req.body;
    requireThat(payload && typeof payload === 'object' && !Array.isArray(payload), 'Expected an update object.');
    const bodyHash = mode() + ':' + hash(JSON.stringify(payload)).toString('hex');
    const event = await prisma.shippingWebhookEvent.upsert({
      where: { bodyHash },
      update: { bodyHash },
      create: { bodyHash, payload, awb: String(payload.awb || '') }
    });
    res.sendStatus(200);
    setImmediate(() => void processWebhook(event.id).catch(() => {}));
  } catch (e) {
    next(e);
  }
}
