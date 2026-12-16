import { InventoryService } from '../inventory/inventory.service';
import { InvoiceFulfilmentService } from './invoice-fulfilment.service';
import { scopeWhere } from './lot-pricing.service';

export interface StockRef { referenceType: string; referenceId: string }

/** Marks a return line whose goods already came back on a delivery challan return: credit only, no stock. */
export const RETURNED_ON_CHALLAN = 'RETURNED_ON_CHALLAN';

/** Every ledger reference an invoice's goods may have left stock under. */
export async function invoiceIssueRefs(tx: any, orderId: string): Promise<StockRef[]> {
  const [challans, order] = await Promise.all([
    tx.deliveryChallan.findMany({
      where: { status: { not: 'CANCELLED' }, OR: [{ sourceInvoiceId: orderId }, { convertedOrderId: orderId }] },
      select: { id: true, sourceInvoiceId: true },
    }),
    tx.order.findUnique({ where: { id: orderId }, select: { partyType: true, sourceQuotationId: true } }),
  ]);
  return [
    { referenceType: 'ORDER', referenceId: orderId },
    ...challans.map((c: any) => ({ referenceType: c.sourceInvoiceId === orderId ? 'INVOICE_FULFILMENT' : 'DELIVERY_CHALLAN', referenceId: c.id })),
    // A franchise order's goods leave HQ on its dispatch, not on its invoice.
    ...(order?.partyType === 'FRANCHISE' && order.sourceQuotationId ? [{ referenceType: 'FRANCHISE_ORDER', referenceId: order.sourceQuotationId }] : []),
  ];
}

/** The references a challan's goods really left stock under; empty when they never did. */
export async function challanIssueRefs(tx: any, challan: { id: string; sourceInvoiceId?: string | null }): Promise<StockRef[]> {
  return tx.stockMovement.findMany({
    where: {
      quantity: { lt: 0 },
      OR: [
        { referenceType: { in: ['DELIVERY_CHALLAN', 'INVOICE_FULFILMENT'] }, referenceId: challan.id },
        ...(challan.sourceInvoiceId ? [{ referenceType: 'ORDER', referenceId: challan.sourceInvoiceId }] : []),
      ],
    },
    distinct: ['referenceType', 'referenceId'],
    select: { referenceType: true, referenceId: true },
  });
}

/** How many base stock units one `unit` of an item is (1 when no conversion is set up). */
export async function baseUnitFactor(tx: any, inventoryItemId: string, unit?: string | null): Promise<number> {
  if (!unit || unit === 'NONE') return 1;
  const { requiredBaseQty } = await InventoryService.convertUnitToBase(inventoryItemId, unit, 1, tx);
  return requiredBaseQty > 0 ? requiredBaseQty : 1;
}

/** Quantity per product returned on challan returns of an invoice's own dispatches. */
export async function challanReturnedQty(tx: any, orderId: string): Promise<Record<string, number>> {
  const lines = await tx.deliveryChallanReturnItem.findMany({
    where: { return: { challan: { sourceInvoiceId: orderId } } },
    select: { productId: true, quantity: true },
  });
  const byProduct: Record<string, number> = {};
  for (const line of lines) if (line.productId) byProduct[line.productId] = (byProduct[line.productId] || 0) + line.quantity;
  return byProduct;
}

/** Quantity per product physically restocked by sales returns of an invoice. */
export async function salesReturnedQty(tx: any, orderId: string): Promise<Record<string, number>> {
  const lines = await tx.returnItem.findMany({
    where: { return: { posOrderId: orderId, status: { not: 'REJECTED' } } },
    select: { productId: true, quantity: true, costProvenance: true },
  });
  const byProduct: Record<string, number> = {};
  for (const line of lines) {
    if (line.productId && line.costProvenance !== RETURNED_ON_CHALLAN) byProduct[line.productId] = (byProduct[line.productId] || 0) + line.quantity;
  }
  return byProduct;
}

/**
 * Dispatched quantity per product for an invoice that ships later. Products
 * missing from the result have no such limit: the invoice issued its stock at
 * once, or the product is not tracked in stock.
 */
export async function dispatchedQty(tx: any, orderId: string): Promise<Record<string, number>> {
  if (!(await InvoiceFulfilmentService.isDeferred(tx, orderId))) return {};
  if (await tx.stockMovement.count({ where: { referenceType: 'ORDER', referenceId: orderId, quantity: { lt: 0 } } })) return {};
  const order = await tx.order.findUnique({ where: { id: orderId }, select: { franchiseId: true } });
  const { lines } = await InvoiceFulfilmentService.state(tx, orderId);
  const byProduct: Record<string, number> = {};
  for (const line of lines) {
    if (byProduct[line.productId] === undefined) {
      const product = await tx.product.findUnique({ where: { id: line.productId }, select: { sku: true } });
      const tracked = product?.sku && await tx.inventoryItem.findFirst({ where: { sku: product.sku, ...(await scopeWhere(tx, order?.franchiseId)) }, select: { id: true } });
      if (!tracked) continue;
      byProduct[line.productId] = 0;
    }
    byProduct[line.productId] += line.fulfilledQty;
  }
  return byProduct;
}

/** A challan's invoice cannot bill more than was delivered and kept. */
export async function assertChallanQuantities(tx: any, challanId: string, lines: Array<{ productId?: string; productName?: string; qty?: number; quantity?: number; unit?: string }>) {
  const items = await tx.deliveryChallanItem.findMany({ where: { challanId }, include: { returns: { select: { quantity: true } } } });
  const kept: Record<string, number> = {};
  const units: Record<string, string> = {};
  for (const item of items) {
    if (!item.productId) continue;
    units[item.productId] = item.unit;
    kept[item.productId] = (kept[item.productId] || 0) + item.quantity - item.returns.reduce((sum: number, r: any) => sum + r.quantity, 0);
  }
  const billed: Record<string, number> = {};
  for (const line of lines) {
    const id = line.productId || '';
    // Billed in another unit than delivered: the quantities do not compare.
    if (kept[id] === undefined || (line.unit && line.unit !== units[id])) continue;
    billed[id] = (billed[id] || 0) + Number(line.qty ?? line.quantity ?? 0);
    if (billed[id] > kept[id] + 0.001) {
      throw new Error(`Cannot bill ${billed[id]} of ${line.productName || 'this item'}: only ${kept[id]} was delivered and kept on this challan.`);
    }
  }
}
