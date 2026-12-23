import type { Shipment } from '@prisma/client';
import { z } from 'zod';
import { AppError } from '../../middleware/error.middleware';

export function requireThat(condition: unknown, message: string, status = 400): asserts condition {
  if (!condition) throw new AppError(message, status);
}
export const pin = z.string().regex(/^[1-9]\d{5}$/);
export const mobile = z
  .string()
  .trim()
  .transform((v) => v.replace(/^(?:\+91|0)\s*/, ''))
  .pipe(z.string().regex(/^[6-9]\d{9}$/));
export const field = z.string().trim().min(1);
export const delivery = z
  .object({
    name: field,
    phone: mobile,
    email: z.string().trim().email(),
    address: field.min(10).max(190),
    address2: z.string().nullish(),
    city: field,
    state: field,
    pincode: pin
  })
  .refine((v) => v.address.length + (v.address2?.length || 0) <= 190);
export const parcel = z.object({
  weightGrams: z.number().int().positive().max(2147483647),
  lengthCm: z.number().finite().min(0.5),
  breadthCm: z.number().finite().min(0.5),
  heightCm: z.number().finite().min(0.5)
});

export function suggestion(text: string) {
  const m = text.match(/(\d+(?:\.\d+)?)\s*(kg|g|ml|l|ltr)\s*$/i);
  return m ? Math.round(+m[1] * (/^(kg|l|ltr)$/i.test(m[2]) ? 1000 : 1)) || null : null;
}

export function packing(items: any[]) {
  const missingSizes = items.filter((i) => !i.weightGrams).map(({ productId, name }) => ({ productId, name }));
  return {
    missingSizes,
    parcel:
      missingSizes.length || !items.length
        ? null
        : {
            weightGrams: Math.ceil(items.reduce((n, i) => n + i.weightGrams * i.quantity, 0)),
            lengthCm: Math.max(...items.map((i) => i.lengthCm)),
            breadthCm: Math.max(...items.map((i) => i.breadthCm)),
            heightCm: items.reduce((n, i) => n + i.heightCm * i.quantity, 0)
          }
  };
}

export function destination(d: any) {
  return {
    toName: d.name || '',
    toPhone: d.phone || '',
    toEmail: d.email || '',
    toAddress: d.address || '',
    toAddress2: d.address2 || null,
    toCity: d.city || '',
    toState: d.state || '',
    toPincode: d.pincode || ''
  };
}

export function address(s: Shipment) {
  return {
    name: s.toName,
    phone: s.toPhone,
    email: s.toEmail,
    address: s.toAddress,
    address2: s.toAddress2,
    city: s.toCity,
    state: s.toState,
    pincode: s.toPincode
  };
}
