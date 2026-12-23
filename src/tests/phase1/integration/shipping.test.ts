import type { Shipment } from '@prisma/client';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  requireTestDatabase,
  ensureHq,
  createUser,
  createFranchise,
  tokenFor,
  startServer,
  call,
  uid,
  createStockedItem
} from '../helpers/fixtures';
import prisma from '../../../lib/prisma';
import { MockGateway } from '../../../modules/shipping/mock.gateway';
import { setGatewayForTests } from '../../../modules/shipping/gateway';
import { ProviderError } from '../../../modules/shipping/shiprocket.client';
import { autoBook } from '../../../modules/shipping/auto-booking';
import { SalesService } from '../../../modules/sales/sales.service';
import { retryWebhooks, trackBatches } from '../../../modules/shipping/shipping.jobs';
requireTestDatabase();
let server: any,
  admin: any,
  branch: any,
  user: any,
  other: any,
  product: any,
  customer: any,
  place: any,
  stock: any,
  hq: any;
let assignments = 0,
  behavior = 'ok',
  sequence = 1000;
let batches = 0;
const fake = new MockGateway();
const parcel = { weightGrams: 500, lengthCm: 12, breadthCm: 10, heightCm: 5 };
const delivery = {
  name: 'Receiver',
  address: '21, Market Street',
  city: 'Chennai',
  state: 'Tamil Nadu',
  pincode: '600001',
  phone: '9' + String(Math.floor(Math.random() * 1e9)).padStart(9, '0'),
  email: uid() + '@example.com'
};
const api = (method, path, body?: any, actor = admin) =>
  call(server.base, method, '/api/shipping' + path, tokenFor(actor), body);
const ok = (r: any, status = 200) => {
  assert.equal(r.status, status, JSON.stringify(r.body));
  return r.body;
};
const post = (path, body = {}) => api('POST', path, body);
const configure = async (values) => ok(await api('PUT', '/settings', { values }));
const path = (id, action = '') => '/shipments/' + id + (action ? '/' + action : '');
const run = async (id, action, body = {}) => ok(await post(path(id, action), body));
const confirm = { courierId: 1, confirmedCharge: 100 };
const get = async (id) => ok(await api('GET', path(id)));
const stockLevel = async () => (await prisma.inventoryItem.findUniqueOrThrow({ where: { id: stock.id } })).currentStock;
before(async () => {
  process.env.SHIPROCKET_MODE = 'mock';
  process.env.SHIPROCKET_WEBHOOK_TOKEN = 'test-hook';
  hq = await ensureHq();
  admin = await createUser('SUPER_ADMIN', null);
  branch = await createFranchise();
  user = await createUser('FRANCHISE_ADMIN', branch.id);
  other = await createUser('FRANCHISE_ADMIN', (await createFranchise()).id);
  server = await startServer();
  setGatewayForTests({
    async request(route, b) {
      if (route === '/orders/cancel/shipment/awbs') {
        if (behavior === 'unclear') throw new ProviderError('No reply', true);
        if (behavior === 'decline') throw new ProviderError('Order id does not exist');
        if (behavior === 'denied') return { message: 'AWB cannot be cancelled' };
        if (behavior === 'pending') return { message: 'Shipment(s) cancellation is in progress' };
        if (behavior === 'empty') return { accepted: true };
        if (behavior === 'final') return { message: 'Shipment(s) have been cancelled' };
      }
      if (route === '/courier/generate/pickup' && behavior === 'queued')
        return { pickup_status: 0, message: 'Already in Pickup Queue' };
      if (route === '/courier/track/awbs' && behavior === 'poll') {
        if (++batches === 1) throw new ProviderError('Temporary problem', true);
        return Object.fromEntries(b.awbs.map((awb) => [awb, { tracking_data: { shipment_status: 7 } }]));
      }

      if (route.startsWith('/shipments/') && behavior === 'no-awb') return { data: { awb: null } };
      if (route.startsWith('/orders/create/') && behavior === 'assigned-at-create')
        return { order_id: b.order_id, shipment_id: b.order_id, awb_code: 'EARLY' + b.order_id };
      if (route === '/courier/assign/awb') {
        assignments++;
        if (behavior === 'timeout') throw new ProviderError('Unclear', true);
        if (behavior === 'refuse') return { awb_assign_status: 0 };
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      if (route.startsWith('/orders/create/') && process.env.SHIPROCKET_MODE === 'live')
        return { order_id: ++sequence, shipment_id: sequence };
      return fake.request(route, b);
    }
  });
  customer = await prisma.customer.create({ data: delivery });
  const sku = 'SHIP-' + uid() + '-500G';
  product = await prisma.product.create({ data: { name: sku, sku, category: 'FINISHED_GOOD', basePrice: 100 } });
  stock = await createStockedItem({ category: 'FINISHED_GOOD', sku, franchiseId: null, qty: 20 });
  await configure({
    autoBooking: false,
    allowFranchiseBooking: false,
    markChallanDelivered: true,
    autoPickup: false,
    autoLabel: false
  });
  place = ok(
    await post('/pickup-locations', { ...delivery, contactName: 'Warehouse', nickname: uid(), isDefault: true }),
    201
  );
  ok(await api('PUT', '/sizes', { items: [{ ...parcel, productId: product.id }] }));
});
after(async () => {
  setGatewayForTests();
  await server?.close();
});

async function source(receiver = false, lots: string[] = [], owner = hq.id, issued = true) {
  const d = await prisma.deliveryChallan.create({
    data: {
      sourceFranchiseId: owner,
      customerId: receiver ? null : customer.id,
      franchiseId: receiver ? branch.id : null,
      challanNumber: uid(),
      totalAmount: 100,
      status: 'IN_TRANSIT',
      items: {
        create: (lots.length ? lots : [null]).map((inventoryBatchId) => ({
          inventoryBatchId,
          productId: product.id,
          productName: product.name,
          quantity: 1,
          rate: 100,
          totalAmount: 100
        }))
      }
    }
  });
  if (issued)
    await prisma.stockMovement.create({
      data: { itemId: stock.id, movementType: 'SALES_OUT', quantity: 1, referenceId: d.id }
    });
  return { sourceType: 'DELIVERY_CHALLAN', sourceId: d.id, pickupLocationId: place.id, delivery, parcel };
}
const create = async (b?: any) => ok(await post('/shipments', b || (await source())), 201);
const status = async (s) => (await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: s.sourceId } })).status;
test('settings, pickup, sizes, rates and simultaneous create/book preserve stock', async () => {
  const initial = await stockLevel();
  assert.equal(ok(await api('GET', '/settings')).mode, 'mock');
  assert.equal(ok(await post('/pickup-locations/' + place.id + '/register')).providerStatus, 'REGISTERED');
  assert.equal(ok(await api('GET', '/sizes?search=' + product.sku)).items[0].weightGrams, 500);
  const b = await source();
  const quote = { ...parcel, pickupLocationId: place.id, deliveryPincode: '600001', declaredValue: 100 };
  assert.equal(ok(await post('/rates', quote)).couriers.length, 4);
  assert.equal(ok(await post('/rates', { ...quote, deliveryPincode: '999999' })).couriers.length, 0);
  const created = await Promise.all([post('/shipments', b), post('/shipments', b)]);
  assert.deepEqual(created.map((r) => r.status).sort(), [201, 409]);
  const s = created.find((r) => r.status === 201)!.body;
  assert.equal((await post('/shipments', b)).status, 409);
  const before = assignments;
  assert.equal((await post(path(s.id, 'book'), { ...confirm, confirmedCharge: 1 })).status, 409);
  const booked = await Promise.all([1, 2].map(() => post(path(s.id, 'book'), confirm)));
  assert.deepEqual(booked.map((r) => r.status).sort(), [200, 409]);
  assert.equal(assignments, before + 1);
  assert.equal((await run(s.id, 'label')).labelUrl, null);
  assert.equal((await run(s.id, 'pickup')).status, 'PICKUP_SCHEDULED');
  assert.equal((await run(s.id, 'cancel', { reason: 'Change address' })).status, 'CANCELLED');
  assert.equal(await stockLevel(), initial);
});
test('uncertain assignment cannot be resent, check recovers it, definite refusal permits retry', async () => {
  const s = await create();
  behavior = 'timeout';
  assert.equal((await run(s.id, 'book', confirm)).status, 'NEEDS_CHECK');
  const n = assignments;
  assert.equal((await post(path(s.id, 'book'), confirm)).status, 409);
  await autoBook();
  assert.equal((await run(s.id, 'check')).status, 'AWB_ASSIGNED');
  assert.equal(assignments, n);
  behavior = 'refuse';
  const t = await create();
  assert.equal((await run(t.id, 'book', confirm)).status, 'FAILED');
  behavior = 'ok';
  assert.ok((await run(t.id, 'book', confirm)).awb);
});
test('mock delivery and return, RTO acknowledgement', async () => {
  const s = await create();
  await run(s.id, 'book', confirm);
  for (let i = 0; i < 5; i++) await run(s.id, 'simulate');
  assert.equal((await post(path(s.id, 'simulate'))).status, 409);
  assert.equal((await get(s.id)).status, 'DELIVERED');
  assert.equal(await status(s), 'IN_TRANSIT');
  const reverse = ok(
    await post(path(s.id, 'return'), { items: [{ productId: product.id, quantity: 1 }], parcel, reason: 'Damaged' }),
    201
  );
  assert.equal(reverse.direction, 'RETURN');
  assert.ok((await run(reverse.id, 'rates')).couriers.length);
  assert.ok((await run(reverse.id, 'book', confirm)).awb);
  const t = await create();
  await run(t.id, 'book', confirm);
  await run(t.id, 'simulate', { event: 'DELIVERY_FAILED' });
  await run(t.id, 'simulate', { event: 'RTO' });
  await run(t.id, 'simulate');
  assert.equal((await run(t.id, 'simulate')).status, 'RTO_DELIVERED');
  assert.ok((await run(t.id, 'note-stock-return')).stockReturnNotedAt);
});

async function hook(awb, id, date, token = 'test-hook', details = {}) {
  const r = await fetch(server.base + '/api/courier/updates', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': token },
    body: JSON.stringify({ ...details, awb, date, shipment_status_id: id, current_status_id: 8 })
  });
  await retryWebhooks();
  return r.status;
}
test('live webhook authentication, deduplication, ordering, customer delivery and receiver isolation', async () => {
  process.env.SHIPROCKET_MODE = 'live';
  try {
    const s = await create(),
      booked = await run(s.id, 'book', confirm);
    const time = '2026-12-23 11:00:00';
    assert.equal(await hook(booked.awb, 7, time, 'bad'), 401);
    assert.equal(await hook('123456', 7, time), 200);
    assert.equal((await prisma.shippingWebhookEvent.findFirstOrThrow({ where: { awb: '123456' } })).status, 'IGNORED');
    await hook(booked.awb, 17, time);
    await hook(booked.awb, 17, time);
    await hook(booked.awb, 6, '2026-12-22 10:00:00');
    const current = await get(s.id);
    assert.equal(current.status, 'OUT_FOR_DELIVERY');
    assert.equal(current.events.filter((e) => e.providerStatusId === 17).length, 1);
    await hook(booked.awb, 7, '2026-12-23 12:00:00');
    assert.equal(await status(s), 'CLOSED');
    const t = await create(await source(true));
    const receiver = await run(t.id, 'book', confirm);
    assert.equal((await api('GET', path(t.id), undefined, other)).status, 404);
    assert.equal('quotedCharge' in ok(await api('GET', path(t.id), undefined, user)), false);
    assert.equal((await api('POST', path(t.id, 'pickup'), {}, user)).status, 403);
    assert.equal((await api('GET', '/settings', undefined, user)).status, 403);
    assert.equal((await api('PUT', '/sizes', { items: [] }, user)).status, 403);
    await hook(receiver.awb, 7, time);
    assert.equal(await status(t), 'IN_TRANSIT');
  } finally {
    process.env.SHIPROCKET_MODE = 'mock';
  }
});
test('multi warehouse needs explicit selection and branch must use own pickup', async () => {
  const lots: string[] = [];
  for (let i = 0; i < 2; i++) {
    const w = await prisma.warehouse.create({ data: { name: uid(), nameKey: uid() } });
    lots.push(
      (
        await prisma.inventoryBatch.create({
          data: { inventoryItemId: stock.id, batchNumber: uid(), initialQty: 1, currentQty: 1, warehouseId: w.id }
        })
      ).id
    );
  }
  const b = await source(false, lots);
  assert.equal(
    ok(await api('GET', '/prefill?sourceType=DELIVERY_CHALLAN&sourceId=' + b.sourceId)).pickupLocationId,
    null
  );
  await configure({ allowFranchiseBooking: true });
  const own = await source(false, [], branch.id);
  assert.equal((await api('POST', '/shipments', own, user)).status, 400);
  const p = ok(
    await post('/pickup-locations', { ...delivery, nickname: uid(), contactName: 'Branch', franchiseId: branch.id }),
    201
  );
  assert.equal((await api('POST', '/shipments', { ...own, pickupLocationId: p.id }, user)).status, 201);
});
test('automatic booking respects activation, charge, weight and one draft per document', async () => {
  const lookup = (b) => prisma.shipment.findFirst({ where: { sourceId: b.sourceId } });
  const off = await source();
  await autoBook();
  assert.equal(await lookup(off), null);
  await configure({ autoBooking: true, maxAutoCharge: 1, maxAutoWeightGrams: 1000 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await prisma.deliveryChallan.update({ where: { id: off.sourceId }, data: { totalAmount: 101 } });
  const unissued = await source(false, [], hq.id, false);
  const warning = 'Stock has not been issued for this challan yet.';
  assert.ok(
    ok(await api('GET', '/prefill?sourceType=DELIVERY_CHALLAN&sourceId=' + unissued.sourceId)).warnings.includes(
      warning
    )
  );
  const costly = await source();
  await autoBook();
  assert.equal((await lookup(unissued))?.lastError, warning);
  assert.equal((await lookup(unissued))?.status, 'DRAFT');
  assert.equal((await lookup(costly))?.status, 'DRAFT');
  await configure({ maxAutoCharge: 200, maxAutoWeightGrams: 10 });
  const heavy = await source();
  await autoBook();
  assert.ok((await lookup(heavy))?.lastError);
  await configure({ maxAutoWeightGrams: 1000 });
  const good = await source();
  await autoBook();
  assert.equal((await lookup(good))?.status, 'AWB_ASSIGNED');
  assert.equal((await lookup(costly))?.status, 'DRAFT');
  assert.equal(await lookup(off), null);
  await configure({ autoBooking: false });
});
test('a dispatched franchise order and its invoice challan share a booking guard', async () => {
  const order = await prisma.franchiseOrder.create({
    data: {
      franchiseId: branch.id,
      status: 'DISPATCHED',
      orderNumber: uid(),
      totalAmount: 100,
      items: { create: { productId: product.id, quantity: 1, unitPrice: 100, totalAmount: 100 } }
    }
  });
  const invoice = await prisma.order.create({
    data: {
      invoiceNum: uid(),
      sourceQuotationId: order.id,
      partyType: 'FRANCHISE',
      partyId: branch.id,
      franchiseId: hq.id,
      subTotal: 100,
      taxAmount: 0,
      totalAmount: 100,
      invoice: { create: { totalAmount: 100, taxAmount: 0, finalAmount: 100 } }
    }
  });
  const dc = await source(true);
  await prisma.deliveryChallan.update({ where: { id: dc.sourceId }, data: { sourceInvoiceId: invoice.id } });
  const fo = { ...dc, sourceType: 'FRANCHISE_ORDER', sourceId: order.id };
  const results = await Promise.all([dc, fo].map((b) => post('/shipments', b)));
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
});
test('stale processing protects the active key until checked and off mode is read-only', async () => {
  const b = await source(),
    s = await create(b);
  await prisma.shipment.update({
    where: { id: s.id },
    data: { status: 'PROCESSING', processingAt: new Date(Date.now() - 310000), providerShipmentId: 'stale' }
  });
  assert.equal((await get(s.id)).status, 'NEEDS_CHECK');
  assert.equal((await post('/shipments', b)).status, 409);
  const n = assignments;
  await run(s.id, 'check');
  assert.equal(assignments, n);
  process.env.SHIPROCKET_MODE = 'off';
  try {
    assert.equal((await api('GET', path(s.id))).status, 404);
    assert.equal((await post('/shipments', b)).status, 403);
  } finally {
    process.env.SHIPROCKET_MODE = 'mock';
  }
});

test('mock automatic booking opt-in does not authorize live charges', async () => {
  await configure({ autoBooking: true });
  process.env.SHIPROCKET_MODE = 'live';
  try {
    assert.equal(ok(await api('GET', '/settings')).values.autoBooking, false);
    const n = assignments;
    await autoBook();
    assert.equal(assignments, n);
  } finally {
    process.env.SHIPROCKET_MODE = 'mock';
    await configure({ autoBooking: false });
  }
});

test('only an explicit retry after an empty AWB check can assign again', async () => {
  const s = await create();
  try {
    behavior = 'timeout';
    const uncertain = await run(s.id, 'book', confirm);
    const n = assignments;
    behavior = 'no-awb';
    assert.ok(uncertain.processingAt);
    assert.equal(ok(await post(path(s.id, 'check')), 409).message, 'Wait 2 minutes, then check again.');
    await prisma.shipment.update({ where: { id: s.id }, data: { processingAt: new Date(Date.now() - 121000) } });
    assert.equal((await run(s.id, 'check')).status, 'FAILED');
    assert.equal(assignments, n);
    const retried = await run(s.id, 'book', confirm);
    assert.equal(retried.status, 'AWB_ASSIGNED');
    assert.equal(retried.providerOrderId, uncertain.providerOrderId);
    assert.equal(assignments, n + 1);
  } finally {
    behavior = 'ok';
  }
});

test('assignment at order creation bypasses the paid AWB endpoint', async () => {
  const s = await create();
  const n = assignments;
  try {
    behavior = 'assigned-at-create';
    assert.match((await run(s.id, 'book', confirm)).awb, /^EARLY/);
    assert.equal(assignments, n);
  } finally {
    behavior = 'ok';
  }
});

test('a sweep stops at ten bookings', async () => {
  await configure({ autoBooking: true, maxAutoWeightGrams: 1000, maxAutoCharge: 200 });
  try {
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (let i = 0; i < 11; i++) await source();
    const n = assignments;
    await autoBook();
    assert.equal(assignments, n + 10);
    await autoBook();
    assert.equal(assignments, n + 11);
  } finally {
    await configure({ autoBooking: false });
  }
});

test('queued pickup, stale assignment and cancellation outcomes preserve the booking until confirmation', async () => {
  const s = await create();
  const booked = await run(s.id, 'book', confirm);
  const cancel = () => post(path(s.id, 'cancel'), { reason: 'Change courier' });
  try {
    behavior = 'queued';
    const pickup = await run(s.id, 'pickup');
    assert.ok(pickup.statusAt);
    await hook(booked.awb, 1, '2020-01-01 10:00:00');
    assert.equal((await get(s.id)).status, 'PICKUP_SCHEDULED');
    for (const [scenario, message] of [
      ['denied', 'AWB cannot be cancelled'],
      ['decline', 'Order id does not exist']
    ]) {
      behavior = scenario;
      assert.equal(ok(await cancel(), 409).message, message);
      const row = await prisma.shipment.findUniqueOrThrow({ where: { id: s.id } });
      assert.equal(row.status, 'PICKUP_SCHEDULED');
      assert.equal(row.lastError, message);
      assert.ok(row.activeKey);
    }
    for (behavior of ['unclear', 'pending', 'empty']) {
      const row = ok(await cancel());
      assert.equal(row.status, 'CANCEL_REQUESTED');
      if (behavior === 'unclear') assert.equal(row.lastError, 'No reply');
    }
    behavior = 'final';
    assert.equal(ok(await cancel()).status, 'CANCELLED');
  } finally {
    behavior = 'ok';
  }
});

test('tracking continues after batch and challan failures and retries terminal deliveries', async (t) => {
  process.env.SHIPROCKET_MODE = 'live';
  try {
    const rows: Shipment[] = [];
    for (let i = 0; i < 2; i++) {
      const s = await create();
      await run(s.id, 'book', confirm);
      rows.push(await prisma.shipment.findUniqueOrThrow({ where: { id: s.id } }));
    }
    const initial = await stockLevel();
    behavior = 'poll';
    const first = rows[0];
    const fail = t.mock.method(
      SalesService,
      'markChallanDelivered',
      async () => {
        throw new Error('Unavailable');
      },
      { times: 1 }
    );
    await trackBatches([...Array(50).fill(first), ...rows]);
    assert.equal(await status(first), 'IN_TRANSIT');
    assert.equal(await status(rows[1]), 'CLOSED');
    assert.equal(batches, 2);
    assert.equal((await get(first.id)).status, 'DELIVERED');
    assert.equal((await get(rows[1].id)).status, 'DELIVERED');
    fail.mock.restore();
    await retryWebhooks();
    for (const row of rows) assert.equal(await status(row), 'CLOSED');
    assert.equal(await stockLevel(), initial);
  } finally {
    behavior = 'ok';
    process.env.SHIPROCKET_MODE = 'mock';
  }
});

test('reattempt retains the count and reason reported by the courier', async () => {
  const draft = await create();
  const booked = await run(draft.id, 'book', confirm);
  await hook(booked.awb, 21, new Date().toISOString(), 'test-hook', {
    delivery_attempt_count: '2',
    undelivered_reason: 'Shop closed'
  });
  const retried = await run(draft.id, 'reattempt', { comments: 'Try tomorrow', date: '2026-12-24' });
  assert.equal(retried.ndrAttempts, 2);
  assert.equal(retried.ndrReason, 'Shop closed');
});
