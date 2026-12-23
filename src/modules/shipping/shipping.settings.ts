import type { Actor } from './types';
import { ProviderError } from './shiprocket.client';
import prisma from '../../lib/prisma';
import { writeAuditLog } from '../../lib/audit-log';
import { mode, gateway } from './gateway';
import { z } from 'zod';
import { requireThat } from './validation';
const key = 'SHIPPING_SETTINGS';
const ids = z.array(z.number().int().positive());
const fields = z.object({
  autoBooking: z.boolean(),
  courierRule: z.enum(['CHEAPEST', 'FASTEST', 'PREFERRED']),
  preferredCourierIds: ids,
  blockedCourierIds: ids,
  maxAutoCharge: z.number().nonnegative().finite(),
  maxAutoWeightGrams: z.number().int().positive(),
  autoLabel: z.boolean(),
  autoPickup: z.boolean(),
  markChallanDelivered: z.boolean(),
  allowFranchiseBooking: z.boolean(),
  fallbackEmail: z.union([z.string().email(), z.literal('')])
});
export type Settings = z.infer<typeof fields> & {
  autoBookingSince: string | null;
};

export async function settings(db: Record<string, any> = prisma): Promise<Settings> {
  const row = await db.systemSetting.findUnique({ where: { key } });
  const { autoBookingMode, ...stored } = JSON.parse(row?.value || '{}');
  // A rehearsal must never authorize live wallet charges.
  if (autoBookingMode && autoBookingMode !== mode()) {
    stored.autoBooking = false;
    stored.autoBookingSince = null;
  }
  return {
    autoBooking: false,
    autoBookingSince: null,
    courierRule: 'CHEAPEST',
    preferredCourierIds: [],
    blockedCourierIds: [],
    maxAutoCharge: 100,
    maxAutoWeightGrams: 5000,
    autoLabel: false,
    autoPickup: false,
    markChallanDelivered: true,
    allowFranchiseBooking: false,
    fallbackEmail: '',
    ...stored
  };
}
export const audit = (db: Record<string, any>, actor: Actor, action: string, recordId?: string, newValue?: unknown) =>
  writeAuditLog(db, { actor, module: 'SHIPPING', action, recordId, newValue });
export const admin = (u: Actor) => u.role === 'SUPER_ADMIN';

export function canBook(u: Actor, s: Settings) {
  return mode() !== 'off' && (admin(u) || (!!u.franchiseId && s.allowFranchiseBooking));
}

export function dispatch(u: Actor, owner: string | null) {
  requireThat(admin(u) || (owner && owner === u.franchiseId), 'Record not found.', 404);
}

export async function configure(u: Actor, b?: Record<string, any>) {
  if (b)
    await prisma.$transaction(async (tx) => {
      const old = await settings(tx),
        next = { ...old, ...fields.partial().parse(b.values ?? b) };
      if (next.autoBooking && !old.autoBooking) next.autoBookingSince = new Date().toISOString();
      const value = JSON.stringify({ ...next, autoBookingMode: mode() });
      await tx.systemSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
      await audit(tx, u, 'SETTINGS', key, next);
    });
  const configured =
    mode() === 'mock' || (mode() === 'live' && !!(process.env.SHIPROCKET_EMAIL && process.env.SHIPROCKET_PASSWORD));
  const bodyHash = { startsWith: mode() + ':' };
  const last = await prisma.shippingWebhookEvent.findFirst({ where: { bodyHash }, orderBy: { receivedAt: 'desc' } });
  return {
    mode: mode(),
    connection: { configured, message: configured ? 'Ready to test' : 'Shipping account is not configured.' },
    webhook: {
      url: '/api/courier/updates',
      tokenConfigured: !!process.env.SHIPROCKET_WEBHOOK_TOKEN,
      lastReceivedAt: last?.receivedAt ?? null,
      failedCount: await prisma.shippingWebhookEvent.count({ where: { status: 'FAILED', bodyHash } })
    },
    values: await settings()
  };
}

export async function testConnection() {
  try {
    const walletBalance = Number((await gateway().request('/account/details/wallet-balance')).data.balance_amount);
    const pickupCount = (await gateway().request('/settings/company/pickup')).data.shipping_address.length;
    return { ok: true, message: 'Connected', walletBalance, pickupCount };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof ProviderError ? error.message : 'Check your courier account settings.',
      walletBalance: null,
      pickupCount: null
    };
  }
}
