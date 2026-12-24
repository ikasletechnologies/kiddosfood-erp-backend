import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import prisma from '../../../lib/prisma';
import app from '../../../app';
import { InventoryService } from '../../../modules/inventory/inventory.service';
import { OnlineOrderService, sellableQty } from '../../../modules/online-store/online-order.service';
import { isFromStore, signedHeaders } from '../../../modules/online-store/store-link';
import { onlineInvoiceLines } from '../../../modules/online-store/online-order-billing';
import { requireTestDatabase, ensureHq, createFranchise, createUser, uid } from '../helpers/fixtures';

requireTestDatabase();
console.log = () => {};
process.env.STORE_LINK_SECRET = 'test-secret-that-is-long-enough-0123456789';

let hq: any, bank: any, admin: any, erp: Server, store: Server, erpUrl = '';
let heard: any[] = [], fixedItems: any[] = [], storeStats: any = {};
let refuse: { status: number; message: string } | null = null;

const listen = (server: Server) => new Promise<string>(done => server.listen(0, '127.0.0.1', () => done(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));

before(async () => {
  hq = await ensureHq();
  bank = await prisma.account.create({ data: { name: `Web bank ${uid()}`, type: 'BANK', balance: 0, franchiseId: null, status: 'ACTIVE' } });
  const user = await createUser('SUPER_ADMIN', null);
  admin = { userId: user.id, role: 'SUPER_ADMIN', fullName: 'Admin' };
  store = createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; }).on('end', () => {
      const ok = isFromStore(req.headers['x-kiddos-timestamp'], req.headers['x-kiddos-signature'], body);
      if (ok) heard.push(JSON.parse(body));
      res.writeHead(!ok ? 401 : refuse?.status || 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(refuse ? { message: refuse.message } : { ok, unlinked: [], items: fixedItems, ...storeStats }));
    });
  });
  process.env.STORE_URL = await listen(store);
  erp = createServer(app);
  erpUrl = await listen(erp);
});
after(() => { for (const s of [erp, store]) { s.closeAllConnections(); s.close(); } });
beforeEach(() => { heard = []; refuse = null; });

async function packet(quantity = 10, gst = 5, expDate = new Date('2035-06-30T00:00:00.000Z')) {
  const sku = `WEB-${uid()}`;
  const product = await prisma.product.create({ data: { name: `Packet ${uid()}`, sku, basePrice: 999, taxPercent: gst } as any });
  const item = await prisma.inventoryItem.create({ data: { name: product.name, sku, category: 'FINISHED_GOOD', unit: 'PC', currentStock: 0, costPrice: 20, gstRate: gst, franchiseId: null } as any });
  if (quantity) await prisma.$transaction(tx => InventoryService.recordMovement(tx, { itemId: item.id, type: 'PURCHASE_IN', quantity, referenceType: 'TEST_FIXTURE', receiveAtCost: { unitCost: 20, batchNumber: `B-${uid()}`, lotNumber: `L-${uid()}`, expDate } }));
  const free = async () => sellableQty(prisma, await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } }));
  return { sku, product, item, free };
}

function webOrder(lines: Array<{ sku: string | null; quantity: number; unitPrice: number }>, extra: any = {}) {
  const subtotal = lines.reduce((s, l) => s + l.quantity * l.unitPrice, 0);
  const { discount = 0, deliveryFee = 0, phone = `9${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`, ...rest } = extra;
  return {
    id: randomUUID(), orderNumber: `KF-${uid()}`, createdAt: new Date().toISOString(), customer: { name: 'Web Buyer', phone, email: `${uid()}@example.com` },
    address: { name: 'Web Buyer', phone, addressLine1: '1 Test Street', city: 'Coimbatore', state: 'Tamil Nadu', pincode: '641001' },
    items: lines.map(l => ({ ...l, name: `Web ${l.sku}` })), subtotal, discount, deliveryFee, total: subtotal - discount + deliveryFee, paymentRef: 'pay_test', ...rest,
  };
}

const post = async (event: any, headers?: Record<string, string>) => {
  const body = JSON.stringify(event);
  const res = await fetch(`${erpUrl}/api/store/events`, { method: 'POST', headers: headers || signedHeaders(body), body });
  return { status: res.status, body: await res.json() as any };
};

test('a paid order arrives once and holds its stock, however often it is sent', async () => {
  const p = await packet(10);
  const order = webOrder([{ sku: p.sku, quantity: 3, unitPrice: 105 }]);
  const answers = await Promise.all([1, 2, 3].map(() => post({ event: 'ORDER', order })));
  assert.deepEqual(answers.map(a => a.status), [200, 200, 200]);
  assert.equal(answers.filter(a => a.body.created).length, 1);
  assert.equal(await prisma.onlineOrder.count({ where: { storeOrderId: order.id } }), 1);
  assert.equal(await p.free(), 7);
  assert.equal((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: p.item.id } })).currentStock, 10);
});

test('unsigned, changed and old messages are refused, and the screen needs a login', async () => {
  const order = webOrder([{ sku: 'X', quantity: 1, unitPrice: 10 }]);
  const body = JSON.stringify({ event: 'ORDER', order });
  const good = signedHeaders(body);
  assert.equal((await post({ event: 'ORDER', order }, { 'content-type': 'application/json' })).status, 401);
  assert.equal((await post({ event: 'ORDER', order: { ...order, total: 1 } }, good)).status, 401);
  assert.equal((await post({ event: 'ORDER', order }, { ...good, 'x-kiddos-timestamp': String(Date.now() - 600_000) })).status, 401);
  assert.equal(await prisma.onlineOrder.count({ where: { storeOrderId: order.id } }), 0);
  assert.equal((await post({ event: 'PING' })).status, 200);
  assert.equal((await fetch(`${erpUrl}/api/online-orders`)).status, 401);
});

test('pack and ship: the invoice is what was paid, the lot goes down, the bank goes up, the store hears it', async () => {
  const a = await packet(10, 5), b = await packet(10, 18);
  const web = webOrder([{ sku: a.sku, quantity: 3, unitPrice: 99 }, { sku: b.sku, quantity: 1, unitPrice: 149.5 }], { discount: 33.33, deliveryFee: 40 });
  const { body } = await post({ event: 'ORDER', order: web });
  await assert.rejects(OnlineOrderService.ship(body.id, { accountId: bank.id }, admin), /Only packed/);
  await OnlineOrderService.pack(body.id, admin);
  bank = await prisma.account.findUniqueOrThrow({ where: { id: bank.id } });
  const shipped = await OnlineOrderService.ship(body.id, { accountId: bank.id, courierName: 'DTDC', trackingNumber: 'T123' }, admin);
  assert.equal(shipped.status, 'SHIPPED');
  assert.equal(shipped.storeStatus, 'SHIPPED');
  assert.deepEqual(heard.map(h => [h.status, h.trackingNumber]), [['PROCESSING', null], ['SHIPPED', 'T123']]);
  const invoice = await prisma.order.findUniqueOrThrow({ where: { id: shipped.erpOrderId! } });
  assert.equal(invoice.orderType, 'ONLINE');
  assert.equal(Number(invoice.totalAmount), web.total);
  const bill = await prisma.invoice.findFirstOrThrow({ where: { orderId: invoice.id } });
  assert.equal(bill.status, 'PAID');
  assert.deepEqual([await a.free(), await b.free()], [7, 9]);
  const lots = await prisma.inventoryBatch.findMany({ where: { inventoryItemId: { in: [a.item.id, b.item.id] } }, orderBy: { currentQty: 'asc' } });
  assert.deepEqual(lots.map(l => l.currentQty), [7, 9]);
  assert.equal(await prisma.inventoryReservation.count({ where: { onlineOrderId: body.id } }), 0);
  const payments = await prisma.payment.findMany({ where: { orderId: invoice.id } as any });
  assert.equal(payments.reduce((s, p) => s + p.paidAmount, 0), web.total);
  assert.deepEqual(payments.map(p => [p.accountId, p.transactionRef]), [[bank.id, 'pay_test']]);
  assert.equal((await prisma.account.findUniqueOrThrow({ where: { id: bank.id } })).balance, bank.balance + web.total);
  await assert.rejects(OnlineOrderService.ship(body.id, { accountId: bank.id }, admin), /shipped/);
  const done = await OnlineOrderService.deliver(body.id, admin);
  assert.deepEqual([done.status, done.storeStatus], ['DELIVERED', 'DELIVERED']);
});

test('two people shipping the same order make one invoice', async () => {
  const p = await packet(5);
  const { body } = await post({ event: 'ORDER', order: webOrder([{ sku: p.sku, quantity: 2, unitPrice: 50 }]) });
  await OnlineOrderService.pack(body.id, admin);
  const results = await Promise.allSettled([OnlineOrderService.ship(body.id, { accountId: bank.id }, admin), OnlineOrderService.ship(body.id, { accountId: bank.id }, admin)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(await p.free(), 3);
});

test('unknown SKU and short stock stop packing until they are solved', async () => {
  const p = await packet(2);
  const { body } = await post({ event: 'ORDER', order: webOrder([{ sku: p.sku, quantity: 5, unitPrice: 50 }, { sku: 'NOT-IN-ERP', quantity: 1, unitPrice: 10 }]) });
  let order = await prisma.onlineOrder.findUniqueOrThrow({ where: { id: body.id } });
  assert.match(order.problem!, /only 2 of 5/);
  assert.match(order.problem!, /NOT-IN-ERP/);
  assert.equal(await p.free(), 0);
  await assert.rejects(OnlineOrderService.pack(body.id, admin), /Solve this first/);
  assert.equal(heard.length, 0);
  const list = await OnlineOrderService.list({ status: 'PROBLEM', search: order.orderNumber });
  assert.equal(list.orders.length, 1);

  const { body: short } = await post({ event: 'ORDER', order: webOrder([{ sku: p.sku, quantity: 1, unitPrice: 50 }]) });
  await prisma.$transaction(tx => InventoryService.recordMovement(tx, { itemId: p.item.id, type: 'PURCHASE_IN', quantity: 10, referenceType: 'TEST_FIXTURE', receiveAtCost: { unitCost: 20, batchNumber: `B-${uid()}`, lotNumber: `L-${uid()}`, expDate: new Date('2035-06-30') } }));
  order = await OnlineOrderService.recheck(short.id, admin) as any;
  assert.equal(order.problem, null);
  assert.equal(await p.free(), 9);
});

test('a SKU corrected on the website is used by "Check again"', async () => {
  const p = await packet(5);
  const web = webOrder([{ sku: null, quantity: 2, unitPrice: 50 }]);
  (web.items[0] as any).id = 'web-line-1';
  const { body } = await post({ event: 'ORDER', order: web });
  assert.match((await prisma.onlineOrder.findUniqueOrThrow({ where: { id: body.id } })).problem!, /no SKU/);
  fixedItems = [{ id: 'web-line-1', sku: p.sku }];
  assert.equal((await OnlineOrderService.recheck(body.id, admin)).problem, null);
  fixedItems = [];
  assert.equal(await p.free(), 3);
});

test('two orders cannot hold the last packet', async () => {
  const p = await packet(1);
  const answers = await Promise.all([1, 2].map(() => post({ event: 'ORDER', order: webOrder([{ sku: p.sku, quantity: 1, unitPrice: 50 }]) })));
  const saved = await prisma.onlineOrder.findMany({ where: { id: { in: answers.map(a => a.body.id) } } });
  assert.equal(saved.filter(o => o.problem).length, 1);
});

test('a cancel on the website gives the stock back; after shipping it asks for a return', async () => {
  const p = await packet(10);
  const web = webOrder([{ sku: p.sku, quantity: 4, unitPrice: 50 }]);
  assert.equal((await post({ event: 'CANCEL', orderId: web.id })).status, 404);
  const { body } = await post({ event: 'ORDER', order: web });
  await post({ event: 'CANCEL', orderId: web.id });
  assert.equal((await prisma.onlineOrder.findUniqueOrThrow({ where: { id: body.id } })).status, 'CANCELLED');
  assert.equal(await p.free(), 10);

  const late = webOrder([{ sku: p.sku, quantity: 4, unitPrice: 50 }]);
  const { body: second } = await post({ event: 'ORDER', order: late });
  await OnlineOrderService.pack(second.id, admin);
  await OnlineOrderService.ship(second.id, { accountId: bank.id }, admin);
  await post({ event: 'CANCEL', orderId: late.id });
  const after = await prisma.onlineOrder.findUniqueOrThrow({ where: { id: second.id } });
  assert.equal(after.status, 'SHIPPED');
  assert.match(after.problem!, /Sales Return/);
  assert.equal(await p.free(), 6);
});

test('an ERP cancel waits for the website to refund; a customer who cancelled first wins', async () => {
  const p = await packet(10);
  const { body } = await post({ event: 'ORDER', order: webOrder([{ sku: p.sku, quantity: 4, unitPrice: 50 }]) });
  refuse = { status: 502, message: 'Refund failed' };
  await assert.rejects(OnlineOrderService.cancel(body.id, admin), /Refund failed/);
  assert.equal(await p.free(), 6);
  refuse = { status: 410, message: 'Cancelled' };
  await assert.rejects(OnlineOrderService.pack(body.id, admin), /cancelled on the website/);
  assert.equal((await prisma.onlineOrder.findUniqueOrThrow({ where: { id: body.id } })).status, 'CANCELLED');
  assert.equal(await p.free(), 10);
});

test('when the website is down, shipping still works and the status is sent later', async () => {
  const p = await packet(10);
  const { body } = await post({ event: 'ORDER', order: webOrder([{ sku: p.sku, quantity: 1, unitPrice: 50 }]) });
  await OnlineOrderService.pack(body.id, admin);
  refuse = { status: 500, message: 'Down' };
  const shipped = await OnlineOrderService.ship(body.id, { accountId: bank.id }, admin);
  assert.deepEqual([shipped.status, shipped.storeStatus, shipped.syncError], ['SHIPPED', 'PROCESSING', 'Down']);
  refuse = null;
  await OnlineOrderService.syncStatuses();
  const synced = await prisma.onlineOrder.findUniqueOrThrow({ where: { id: body.id } });
  assert.deepEqual([synced.storeStatus, synced.syncError], ['SHIPPED', null]);
});

test('a branch customer with the same phone is not taken over', async () => {
  const branch = await createFranchise('Web branch');
  const phone = `8${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;
  const theirs = await prisma.customer.create({ data: { name: 'Branch buyer', phone, franchiseId: branch.id } as any });
  const p = await packet(10);
  const { body } = await post({ event: 'ORDER', order: webOrder([{ sku: p.sku, quantity: 1, unitPrice: 50 }], { phone }) });
  await OnlineOrderService.pack(body.id, admin);
  const shipped = await OnlineOrderService.ship(body.id, { accountId: bank.id }, admin);
  const invoice = await prisma.order.findUniqueOrThrow({ where: { id: shipped.erpOrderId! } });
  assert.notEqual(invoice.customerId, theirs.id);
});

test('stock sent to the website leaves out held and expired packets', async () => {
  const p = await packet(10), old = await packet(6, 5, new Date('2020-01-01'));
  await post({ event: 'ORDER', order: webOrder([{ sku: p.sku, quantity: 3, unitPrice: 50 }]) });
  await OnlineOrderService.syncStock(true);
  const sent = new Map(heard.find(h => h.event === 'STOCK').stock.map((s: any) => [s.sku, s.quantity]));
  assert.deepEqual([sent.get(p.sku), sent.get(old.sku)], [7, 0]);
  heard = [];
  await OnlineOrderService.syncStock();
  assert.equal(heard.length, 0);
});

test('tax inside the price: lines always add up to the amount paid', () => {
  for (const gst of [0, 5, 12, 18]) for (const discount of [0, 0.01, 33.33, 149]) {
    const items = [{ productId: 'a', name: 'A', quantity: 3, unitPrice: 33.33, gst }, { productId: 'b', name: 'B', quantity: 1, unitPrice: 49.5, gst }];
    const lines = onlineInvoiceLines(items, discount);
    const total = lines.reduce((s, l) => s + l.rate * l.quantity - l.discountAmount + l.taxAmount, 0);
    assert.equal(Math.round(total * 100), Math.round((149.49 - Math.min(discount, 149.49)) * 100));
    assert.ok(lines.every(l => l.discountAmount >= 0 && l.taxAmount >= 0));
  }
});

test('a new order is unseen until HQ has had it on screen', async () => {
  const start = (await OnlineOrderService.unseen()).count;
  const send = async () => (await post({ event: 'ORDER', order: webOrder([{ sku: 'X', quantity: 1, unitPrice: 10 }]) })).body.id as string;
  const first = await send(), second = await send(), cancelled = await send();
  await prisma.onlineOrder.update({ where: { id: cancelled }, data: { status: 'CANCELLED' } });
  assert.equal((await OnlineOrderService.unseen()).count, start + 2);
  assert.equal((await OnlineOrderService.markSeen([first])).count, start + 1);
  const { seenAt } = await prisma.onlineOrder.findUniqueOrThrow({ where: { id: first } });
  assert.ok(seenAt);
  assert.equal((await OnlineOrderService.markSeen([first, second])).count, start);
  assert.deepEqual((await prisma.onlineOrder.findUniqueOrThrow({ where: { id: first } })).seenAt, seenAt);
  await assert.rejects(OnlineOrderService.markSeen('all'), /Invalid order list/);
  assert.equal((await fetch(`${erpUrl}/api/online-orders/unseen`)).status, 401);
});

test('the website dashboard comes from the store without personal details, and says so when the store is down', async () => {
  await assert.rejects(OnlineOrderService.websiteDashboard(), (e: any) => e.statusCode === 502 && /did not send/.test(e.message));
  storeStats = {
    stats: { totalOrders: 1 }, topProducts: [{ id: 'p', name: 'Ragi', totalSold: 2 }], ordersByStatus: [{ status: 'CONFIRMED', _count: { id: 1 } }],
    recentOrders: [{ id: 'o', orderNumber: 'KF-1', status: 'CONFIRMED', paymentStatus: 'PAID', total: '230.50', createdAt: 'now', shippingAddress: { phone: '9' }, user: { name: 'Anu', email: 'a@example.com' } }],
  };
  try {
    assert.deepEqual(await OnlineOrderService.websiteDashboard(), {
      stats: { totalOrders: 1 }, topProducts: [{ id: 'p', name: 'Ragi', totalSold: 2 }], ordersByStatus: [{ status: 'CONFIRMED', count: 1 }],
      recentOrders: [{ id: 'o', orderNumber: 'KF-1', status: 'CONFIRMED', paymentStatus: 'PAID', total: 230.5, createdAt: 'now', customerName: 'Anu' }],
    });
    assert.equal(heard.at(-1).event, 'DASHBOARD');
  } finally { storeStats = {}; }
  refuse = { status: 500, message: 'Store is down' };
  await assert.rejects(OnlineOrderService.websiteDashboard(), (e: any) => e.statusCode === 502 && /Store is down/.test(e.message));
  assert.equal((await fetch(`${erpUrl}/api/online-orders/dashboard`)).status, 401);
});
