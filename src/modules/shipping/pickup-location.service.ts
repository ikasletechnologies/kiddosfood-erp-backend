import type { Actor } from './types';
import { ProviderError } from './shiprocket.client';
import prisma from '../../lib/prisma';
import { z } from 'zod';
import { admin, audit, dispatch } from './shipping.settings';
import { delivery, field, requireThat } from './validation';
import { gateway, mode } from './gateway';
const meta = z.object({
  nickname: field.max(36),
  warehouseId: field.nullish(),
  franchiseId: field.nullish(),
  isDefault: z.boolean().optional(),
  isActive: z.boolean().optional()
});
export const locations = (u: Actor) =>
  prisma.shippingPickupLocation.findMany({
    where: admin(u) ? {} : { franchiseId: u.franchiseId },
    orderBy: { nickname: 'asc' }
  });

export async function location(u: Actor, id: string) {
  const p = await prisma.shippingPickupLocation.findUnique({ where: { id: field.parse(id) } });
  requireThat(p?.isActive, 'Select an active pickup location.');
  dispatch(u, p.franchiseId);
  return p;
}

export async function saveLocation(u: Actor, b: Record<string, any>, id?: string) {
  return prisma.$transaction(async (tx) => {
    const old = id ? await tx.shippingPickupLocation.findUniqueOrThrow({ where: { id } }) : null;
    if (old?.providerStatus === 'REGISTERED')
      requireThat(
        Object.keys(b).every((k) => ['warehouseId', 'isActive', 'isDefault'].includes(k)),
        'Registered addresses cannot be edited.',
        409
      );
    const v = { ...old, ...b },
      m = meta.parse(v);
    requireThat(/\d/.test(v.address || ''), 'Include the door or plot number in the address.');
    const { name, ...addr } = delivery.parse({ ...v, name: v.contactName });
    const data = { ...m, ...addr, contactName: name, updatedBy: u.userId };
    if (m.isDefault)
      await tx.shippingPickupLocation.updateMany({
        where: { franchiseId: m.franchiseId ?? null, isDefault: true },
        data: { isDefault: false }
      });
    const row = id
      ? await tx.shippingPickupLocation.update({ where: { id }, data })
      : await tx.shippingPickupLocation.create({ data: { ...data, createdBy: u.userId } });
    await audit(tx, u, 'LOCATION', row.id);
    return row;
  });
}

export async function register(u: Actor, id?: string) {
  const g = gateway();
  const remote = (await g.request('/settings/company/pickup')).data.shipping_address;
  const result: any[] = [];
  for (const p of await prisma.shippingPickupLocation.findMany({ where: { id } })) {
    const match = remote.find((r) => r.pickup_location === p.nickname);
    if (!match && !id) continue;
    if (mode() === 'mock' && p.providerId && !p.providerId.startsWith('MOCK')) continue;
    let providerId = match?.id,
      providerError: string | null = null;
    try {
      if (match && String(match.pin_code) !== p.pincode) providerError = 'This nickname has a different PIN.';
      else if (!match && !/\d/.test(p.address)) providerError = 'Include the door or plot number in the address.';
      else if (!match)
        providerId = (
          await g.request('/settings/company/addpickup', {
            pickup_location: p.nickname,
            name: p.contactName,
            phone: p.phone,
            email: p.email,
            address: p.address,
            address_2: p.address2,
            city: p.city,
            state: p.state,
            pin_code: p.pincode,
            country: 'India'
          })
        ).pickup_id;
      if (!providerId && !providerError) providerError = 'Could not register pickup location.';
    } catch (error) {
      providerError = error instanceof ProviderError ? error.message : 'Check the pickup address and courier account.';
    }
    result.push(
      await prisma.$transaction(async (tx) => {
        const row = await tx.shippingPickupLocation.update({
          where: { id: p.id, updatedAt: p.updatedAt },
          data: {
            providerId: providerError ? null : String(providerId),
            providerStatus: providerError ? 'FAILED' : 'REGISTERED',
            providerError,
            updatedBy: u.userId
          }
        });
        await audit(tx, u, 'REGISTER', p.id);
        return row;
      })
    );
  }
  return id ? result[0] : result;
}
