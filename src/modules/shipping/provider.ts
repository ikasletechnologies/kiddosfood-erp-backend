import type { Shipment } from '@prisma/client';
import { gateway } from './gateway';
import { address, delivery, parcel, pin, requireThat } from './validation';
import { assigned, reason, ProviderError } from './shiprocket.client';
import { settings } from './shipping.settings';
type RateInput = Pick<
  Shipment,
  | 'mode'
  | 'direction'
  | 'weightGrams'
  | 'lengthCm'
  | 'breadthCm'
  | 'heightCm'
  | 'declaredValue'
  | 'toPincode'
  | 'pickupSnapshot'
>;
export const ref = (s: Shipment) => (s.mode === 'live' ? Number(s.providerShipmentId) : s.providerShipmentId);

export function dimensions(s: RateInput) {
  return { length: s.lengthCm, breadth: s.breadthCm, height: s.heightCm, weight: s.weightGrams / 1000 };
}

// Shiprocket leaves the coverage and WhatsApp fees out of `rate` but takes them from the wallet.
// WhatsApp is quoted before 18% GST; coverage is quoted as charged.
export function totalCharge(c: any) {
  const extras = (+c.coverage_charges || 0) + (+c.whatsapp_charges || 0) * 1.18;
  return { extras: Math.round(extras * 100) / 100, rate: Math.round((+c.rate + extras) * 100) / 100 };
}

export async function rates(s: RateInput) {
  parcel.parse(s);
  requireThat(Number.isFinite(s.declaredValue) && s.declaredValue >= 0, 'Check the shipment value.');
  const query = new URLSearchParams({
    pickup_postcode: pin.parse((s.pickupSnapshot as any).pincode),
    delivery_postcode: pin.parse(s.toPincode),
    cod: 0,
    is_return: Number(s.direction === 'RETURN'),
    declared_value: s.declaredValue,
    ...dimensions(s)
  } as any);
  const { data } = await gateway(s.mode).request('/courier/serviceability/?' + query);
  const blocked = (await settings()).blockedCourierIds;
  const recommended = Number(data?.recommended_courier_company_id);
  const couriers = (data?.available_courier_companies || [])
    .filter(
      (c) =>
        c.rate != null &&
        String(c.rate).trim() &&
        Number.isFinite(+c.rate) &&
        +c.rate >= 0 &&
        !blocked.includes(+c.courier_company_id)
    )
    .map((c) => ({
      courierId: +c.courier_company_id,
      name: c.courier_name,
      rate: totalCharge(c).rate,
      freight: +(c.freight_charge ?? c.rate),
      otherCharges: (+c.other_charges || 0) + totalCharge(c).extras,
      rtoCharge: +c.rto_charges || 0,
      estimatedDays: +c.estimated_delivery_days || null,
      etd: c.etd || null,
      rating: +c.rating || null,
      chargeWeightKg: +c.charge_weight || s.weightGrams / 1000,
      recommended: +c.courier_company_id === recommended
    }))
    .sort((a, b) => a.rate - b.rate);
  return { couriers, recommendedCourierId: couriers.find((c) => c.recommended)?.courierId ?? null };
}

function contact(prefix: string, a: any) {
  return Object.fromEntries(
    Object.entries({
      customer_name: a.name,
      last_name: '',
      address: a.address,
      address_2: a.address2 || '',
      country: 'India',
      city: a.city,
      state: a.state,
      pincode: a.pincode,
      phone: a.phone,
      email: a.email
    }).map(([k, v]) => [prefix + '_' + k, v])
  );
}

export function orderItem(i: { name: string; sku: string; quantity: number; unit: string; rate: number }) {
  requireThat(i.quantity > 0 && Number.isFinite(i.quantity), 'Check item quantity.');
  const whole = Number.isInteger(i.quantity);
  const suffix = whole ? '' : (' (' + i.quantity + ' ' + i.unit + ')').slice(0, 200);
  return {
    name: i.name.slice(0, 200 - suffix.length) + suffix,
    sku: i.sku.slice(0, 50),
    units: whole ? i.quantity : 1,
    selling_price: whole ? i.rate : i.quantity * i.rate
  };
}

export async function order(s: Shipment) {
  const reverse = s.direction === 'RETURN',
    to = delivery.parse(address(s));
  const r = await gateway(s.mode).request(reverse ? '/orders/create/return' : '/orders/create/adhoc', {
    order_id: s.shipmentNumber,
    order_date: new Date(+s.createdAt + 19800000)
      .toISOString()
      .slice(0, reverse ? 10 : 16)
      .replace('T', ' '),
    ...(reverse
      ? { ...contact('pickup', s.pickupSnapshot), ...contact('shipping', to) }
      : { pickup_location: (s.pickupSnapshot as any).nickname, ...contact('billing', to), shipping_is_billing: true }),
    order_items: (s.items as unknown as Parameters<typeof orderItem>[0][]).map(orderItem),
    sub_total: s.declaredValue,
    payment_method: 'Prepaid',
    ...dimensions(s)
  });
  if (!r.order_id || !r.shipment_id) throw new ProviderError('Check the courier order.', true);
  return {
    providerOrderId: String(r.order_id),
    providerShipmentId: String(r.shipment_id),
    awb: r.awb_code || r.awb || null,
    courierName: r.courier_name || s.courierName
  };
}

export async function assign(s: Shipment) {
  const r = await gateway(s.mode).request('/courier/assign/awb', {
    shipment_id: ref(s),
    courier_id: s.courierId,
    is_return: Number(s.direction === 'RETURN')
  });
  const a = r.response?.data;
  if (assigned(JSON.stringify(r))) throw new ProviderError(reason(r) || 'Check the assigned AWB.', true);
  if (r.awb_assign_status !== 1 || !a?.awb_code)
    throw new ProviderError(
      reason(r) || 'Courier could not assign an AWB.',
      r.awb_assign_status !== 0 || !!a?.awb_code
    );
  return {
    awb: String(a.awb_code),
    courierName: a.courier_name || s.courierName,
    chargedAmount: a.freight_charges != null && Number.isFinite(+a.freight_charges) ? +a.freight_charges : null,
    pickupDate: a.pickup_scheduled_date
  };
}

export async function cancellation(s: Shipment) {
  const g = gateway(s.mode);
  const reply = s.awb
    ? await g.request('/orders/cancel/shipment/awbs', { awbs: [s.awb] })
    : await g.request('/orders/cancel', { ids: [s.mode === 'live' ? Number(s.providerOrderId) : s.providerOrderId] });
  const message = reason(reply);
  if (
    /cannot|can not|refused|failed|not allowed|could not/i.test(message) ||
    reply.success === false ||
    reply.status_code >= 400 ||
    reply.status >= 400 ||
    reply.error
  )
    throw new ProviderError(
      message || 'Courier refused cancellation.',
      reply.status_code >= 500 || reply.status >= 500
    );
  if (
    reply.status === 'CANCELLED' ||
    /successfully cancelled|cancelled successfully|already in cancelled|(?:has|have) been cancelled/i.test(message)
  )
    return true;
  if (reply.accepted || /in progress|in processing|request has been submitted|being cancelled/i.test(message))
    return false;
  throw new ProviderError(message || 'Check cancellation with the courier.', true);
}
export async function cancelOrder(s: Shipment) {
  requireThat(await cancellation(s), 'Confirm cancellation with the courier first.', 409);
}
