import { AppError } from '../../middleware/error.middleware';

/** Gives back the stock an online order was holding. */
export async function freeOnlineOrderStock(tx: any, onlineOrderId: string) {
  const held = await tx.inventoryReservation.findUnique({ where: { onlineOrderId }, select: { id: true } });
  if (!held) return;
  await tx.inventoryReservationAllocation.deleteMany({ where: { reservationId: held.id } });
  await tx.inventoryReservation.delete({ where: { id: held.id } });
}

/** Locks a packed online order and frees its stock, so the invoice being made in this transaction can take it. */
export async function takeOnlineOrderForBilling(tx: any, onlineOrderId: string) {
  await tx.$queryRaw`SELECT id FROM "OnlineOrder" WHERE id = ${onlineOrderId} FOR UPDATE`;
  const order = await tx.onlineOrder.findUnique({ where: { id: onlineOrderId } });
  if (!order) throw new AppError('Online order not found.', 404);
  if (order.status !== 'PACKED') throw new AppError(`Online order ${order.orderNumber} is ${order.status.toLowerCase()} and cannot be shipped.`, 409);
  await freeOnlineOrderStock(tx, onlineOrderId);
  return order;
}

const paise = (n: number) => Math.round(n * 100);

/**
 * Online prices include GST. Splits each line into taxable value and tax, and
 * shares the order's discount over the lines, so the invoice comes to exactly
 * what the customer paid.
 */
export function onlineInvoiceLines(
  items: Array<{ productId: string; name: string; quantity: number; unitPrice: number; gst: number }>,
  discount: number,
) {
  const gross = items.map(i => paise(i.unitPrice * i.quantity));
  const all = gross.reduce((s, g) => s + g, 0);
  let left = Math.min(paise(discount), all);
  return items.map((item, n) => {
    const share = n === items.length - 1 ? left : Math.min(left, all ? Math.round(paise(discount) * gross[n] / all) : 0);
    left -= share;
    const withoutTax = (amount: number) => amount - Math.round(amount * item.gst / (100 + item.gst));
    const net = gross[n] - share;
    const taxable = withoutTax(net);
    const before = Math.max(taxable, withoutTax(gross[n]));
    return {
      productId: item.productId, productName: item.name, quantity: item.quantity, gst: item.gst,
      rate: before / 100 / item.quantity, discountAmount: (before - taxable) / 100, taxAmount: (net - taxable) / 100,
    };
  });
}
