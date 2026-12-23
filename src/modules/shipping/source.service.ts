import type { Actor } from './types';
import prisma from '../../lib/prisma';
import { admin, dispatch, settings } from './shipping.settings';
import { history } from './gateway';
import { field, packing, requireThat } from './validation';
export const DC = 'DELIVERY_CHALLAN',
  FO = 'FRANCHISE_ORDER';
export const eligible = (type: string, status: string) =>
  type === DC ? ['OPEN', 'IN_TRANSIT'].includes(status) : status === 'DISPATCHED';
export const document = (db: Record<string, any>, type: string, id: string) =>
  type === DC
    ? db.deliveryChallan.findUnique({ where: { id }, include: { items: true, customer: true, dealer: true } })
    : db.franchiseOrder.findUnique({ where: { id }, include: { items: true } });

function sameGoods(a: any[], b: Record<string, any>[]) {
  const qty = (rows: any[], id: string) => rows.reduce((n, i) => n + (i.productId === id ? i.quantity : 0), 0);
  return [...a, ...b].every((i) => i.productId && Math.abs(qty(a, i.productId) - qty(b, i.productId)) < 0.0001);
}

export async function movement(db: Record<string, any>, type: string, doc: any) {
  const challan = type === DC;
  const orders =
    challan && !doc.sourceInvoiceId
      ? []
      : await db.order.findMany({
          where: challan
            ? { id: doc.sourceInvoiceId }
            : {
                partyType: 'FRANCHISE',
                partyId: doc.franchiseId,
                OR: [{ sourceQuotationId: doc.id }, { invoice: { notes: { contains: doc.orderNumber } } }]
              },
          include: { invoice: true, orderItems: true }
        });
  const related = [{ sourceType: type, sourceId: doc.id }],
    bills = [...related];
  const lots = doc.items.map((i) => i.inventoryBatchId).filter(Boolean);
  for (const order of orders) {
    if (challan && order.partyType === 'FRANCHISE') {
      const linked = await db.franchiseOrder.findMany({
        where: { franchiseId: order.partyId },
        select: { id: true, orderNumber: true }
      });
      for (const f of linked)
        if (f.id === order.sourceQuotationId || order.invoice?.notes?.includes(f.orderNumber))
          related.push({ sourceType: FO, sourceId: f.id });
    }
    const siblings = await db.deliveryChallan.findMany({
      where: { sourceInvoiceId: order.id, status: { not: 'CANCELLED' } },
      include: { items: true }
    });
    if (!challan) {
      for (const c of siblings) {
        const ref = { sourceType: DC, sourceId: c.id };
        related.push(ref);
        if (siblings.length === 1 && sameGoods(c.items, doc.items)) bills.push(ref);
      }
      lots.push(...order.orderItems.map((i) => i.inventoryBatchId).filter(Boolean));
    }
    if ((!challan || siblings.length === 1) && sameGoods(order.orderItems, doc.items))
      for (const sourceId of [order.id, order.invoice?.id].filter(Boolean))
        bills.push({ sourceType: 'SALE_INVOICE', sourceId });
  }
  return { related, bills, lots };
}

export async function bill(db: Record<string, any>, bills: any[], value: number) {
  const required = value >= 50000;
  const row = await db.eWayBill.findFirst({
    where: {
      OR: bills,
      status: 'GENERATED',
      provider: history() === 'live' ? 'PERIONE_PRODUCTION' : undefined,
      validUntil: { gt: new Date() },
      ewbNumber: { not: null }
    },
    orderBy: { validUntil: 'desc' }
  });
  const number = row?.ewbNumber || null;
  return { required, number, message: required && !number ? 'Generate a valid e-way bill before booking.' : null };
}

export async function prefill(
  u: Actor,
  type: string,
  id: string,
  db: Record<string, any> = prisma,
  allowInactive = false
) {
  requireThat(type === DC || type === FO, 'Choose a challan or franchise order.');
  const d = await document(db, type, field.parse(id));
  requireThat(d, 'Document not found.', 404);
  const from = d.sourceFranchiseId ? await db.franchise.findUnique({ where: { id: d.sourceFranchiseId } }) : null;
  const owner = from?.isHQ ? null : d.sourceFranchiseId || null;
  dispatch(u, owner);
  requireThat(allowInactive || eligible(type, d.status), 'Dispatch this document before shipping.', 409);
  const receiver = d.customerId || d.dealerId ? null : d.franchiseId;
  const party =
    d.customer || d.dealer || (receiver && (await db.franchise.findUnique({ where: { id: receiver } }))) || {};
  const place =
    receiver &&
    (await db.shippingPickupLocation.findFirst({
      where: { franchiseId: receiver, isActive: true },
      orderBy: { isDefault: 'desc' }
    }));
  const cfg = await settings(db);
  const warnings: string[] = [];
  if (
    type === DC &&
    !d.sourceInvoiceId &&
    !(await db.stockMovement.findFirst({ where: { referenceId: d.id }, select: { id: true } }))
  )
    warnings.push('Stock has not been issued for this challan yet.');
  if (party.shippingAddress && party.shippingAddress !== party.address)
    warnings.push('Confirm the shipping city, state and PIN.');
  const a = place || party;
  const delivery = {
    name: a.contactName || party.name || '',
    phone: a.phone || a.contactNum || '',
    email: a.email || cfg.fallbackEmail,
    address: a.shippingAddress || a.address || '',
    address2: a.address2 || '',
    city: a.city || party.location || '',
    state: a.state || '',
    pincode: a.pincode || ''
  };
  const { related, lots, bills } = await movement(db, type, d);
  const batches = await db.inventoryBatch.findMany({ where: { id: { in: lots } }, select: { warehouseId: true } });
  const warehouses = [...new Set(batches.map((i) => i.warehouseId).filter(Boolean))];
  const pickupLocations = await db.shippingPickupLocation.findMany({
    where: { franchiseId: owner, isActive: true },
    orderBy: { isDefault: 'desc' }
  });
  const multi = !owner && warehouses.length > 1;
  if (multi) warnings.push('Several warehouses supply this shipment. Choose a pickup location.');
  const pickupLocationId = multi
    ? null
    : (owner
        ? pickupLocations[0]
        : pickupLocations.find((p) => p.warehouseId && p.warehouseId === warehouses[0]) ||
          pickupLocations.find((p) => p.isDefault)
      )?.id || null;
  const products = await db.product.findMany({
    where: { id: { in: d.items.map((i) => i.productId).filter(Boolean) } },
    include: { shippingSize: true }
  });
  const items = d.items.map((i) => {
    const p = products.find((p) => p.id === i.productId),
      s = p?.shippingSize;
    return {
      productId: i.productId,
      name: i.productName || p?.name,
      sku: p?.sku || i.productId || i.id,
      quantity: i.quantity,
      unit: i.unit || 'PCS',
      rate: i.rate ?? i.unitPrice,
      weightGrams: s?.weightGrams ?? null,
      lengthCm: s?.lengthCm,
      breadthCm: s?.breadthCm,
      heightCm: s?.heightCm
    };
  });
  const existing = await db.shipment.findFirst({
    where: { mode: history(), direction: 'FORWARD', OR: related, activeKey: { not: null } }
  });
  const source = {
    sourceType: type,
    sourceId: id,
    number: d.challanNumber || d.orderNumber,
    date: d.challanDate || d.actualDispatchDate || d.updatedAt,
    partyName: party.name,
    partyType: d.customerId ? 'CUSTOMER' : d.dealerId ? 'DEALER' : 'FRANCHISE',
    amount: d.totalAmount,
    fromName: from?.name || 'HQ',
    hasShipment: !!existing,
    shipmentId: existing?.id || null
  };
  const data = {
    source,
    pickupLocations,
    pickupLocationId,
    delivery,
    items,
    ...packing(items),
    declaredValue: d.totalAmount,
    ewb: await bill(db, bills, d.totalAmount),
    warnings,
    existingShipmentId: source.shipmentId
  };
  return { data, related, owner, receiver, d };
}

export async function candidates(u: Actor, q: Record<string, any>, since?: Date) {
  const hq = await prisma.franchise.findFirst({ where: { isHQ: true } });
  const search = { contains: String(q.search || ''), mode: 'insensitive' as const };
  const orderBy = { updatedAt: 'desc' as const };
  const take = since ? undefined : 50;
  const docs: any[] = [];
  if (!q.type || q.type === DC) {
    const rows = await prisma.deliveryChallan.findMany({
      where: {
        status: { in: ['IN_TRANSIT', 'OPEN'] },
        createdAt: { gt: since },
        sourceFranchiseId: admin(u) ? undefined : u.franchiseId,
        OR: [
          { challanNumber: search },
          { customer: { name: search } },
          { dealer: { name: search } },
          { franchiseId: { in: (await prisma.franchise.findMany({ where: { name: search } })).map((f) => f.id) } }
        ]
      },
      take,
      orderBy
    });
    for (const r of rows)
      if (!since || q.allow || !r.sourceFranchiseId || r.sourceFranchiseId === hq?.id) docs.push({ type: DC, ...r });
  }
  if (admin(u) && (!q.type || q.type === FO)) {
    const rows = await prisma.franchiseOrder.findMany({
      where: {
        status: 'DISPATCHED',
        AND: [
          { OR: [{ orderNumber: search }, { franchise: { name: search } }] },
          since
            ? { OR: [{ actualDispatchDate: { gt: since } }, { actualDispatchDate: null, updatedAt: { gt: since } }] }
            : {}
        ]
      },
      orderBy,
      take
    });
    for (const r of rows) docs.push({ type: FO, ...r });
  }
  return docs.sort((a, b) => +b.updatedAt - +a.updatedAt).slice(0, take);
}

export async function sources(u: Actor, q: Record<string, any>) {
  const result: any[] = [];
  for (const d of await candidates(u, q)) result.push((await prefill(u, d.type, d.id)).data.source);
  return result;
}
