// ERP 360 audit (docs/erp-360-audit/32_WHOLE_PROJECT_BUG_LIST.md): retry-safe
// creation (ERP-02, ERP-17), one conversion per source (ERP-03, ERP-14), branch
// ownership (ERP-04, ERP-05, ERP-15), payment status (ERP-13), log contents
// (ERP-16) and bin codes (ERP-24).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, ensureHq, createFranchise, createUser, tokenFor, startServer, call, createStockedItem, uid } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';

requireTestDatabase();

let srv: { base: string; close: () => Promise<void> };
let hq: any, A: any, B: any, sa: any, faA: any, faB: any, product: any;
const PRICE = 70;

before(async () => {
  hq = await ensureHq();
  A = await createFranchise('A');
  B = await createFranchise('B');
  sa = await createUser('SUPER_ADMIN', null);
  faA = await createUser('FRANCHISE_ADMIN', A.id);
  faB = await createUser('FRANCHISE_ADMIN', B.id);
  const sku = `FG-${uid().toUpperCase()}-500G`;
  const item = await createStockedItem({ franchiseId: null, qty: 100, category: 'FINISHED_GOOD', sku, franchisePrice: PRICE });
  await prisma.inventoryItem.update({ where: { id: item.id }, data: { customerPrice: 100, dealerPrice: 80, gstRate: 5 } });
  product = await prisma.product.create({ data: { name: item.name, sku, basePrice: PRICE, taxPercent: 5, productType: 'FINISHED_GOOD', category: 'FINISHED_GOOD' } });
  srv = await startServer();
});
after(async () => { await srv?.close(); });

const post = (path: string, user: any, body: any) => call(srv.base, 'POST', path, tokenFor(user), body);
const get = (path: string, user: any) => call(srv.base, 'GET', path, tokenFor(user));
const statuses = (rs: { status: number }[]) => rs.map(r => r.status).sort();

const orderBody = (key?: string) => ({ orderType: 'REQUEST', items: [{ productId: product.id, quantity: 2 }], idempotencyKey: key });
const invoiceBody = (extra: any = {}) => ({ franchiseId: hq.id, partyType: 'CUSTOMER', stateOfSupply: 'Tamil Nadu', customerName: `Walk-in ${uid()}`, pendingAllocationConfirmed: true, items: [{ productId: product.id, productName: product.name, quantity: 1, unit: 'PC' }], ...extra });
const franchiseInvoiceBody = (order: any, extra: any = {}) => invoiceBody({ partyType: 'FRANCHISE', partyId: order.franchiseId, sourceFranchiseOrderId: order.id, ...extra });
const newOrder = async (user = faA) => { const r = await post('/api/franchise-orders', user, orderBody()); assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body; };
const makeChallan = (data: any = {}) => prisma.deliveryChallan.create({
  data: { challanNumber: `DC-T-${uid()}`, status: 'CLOSED', stateOfSupply: 'Tamil Nadu', sourceFranchiseId: null, subTotal: 100, taxAmount: 5, totalAmount: 105, ...data,
    items: { create: [{ productId: product.id, productName: product.name, quantity: 1, unit: 'PC', rate: 100, taxPercent: 5, taxAmount: 5, totalAmount: 105 }] } } as any
});

test('ERP-17: one submit places one order and one debit, even when sent five times at once', async () => {
  const before = (await prisma.franchise.findUniqueOrThrow({ where: { id: A.id } })).outstandingAmount;
  const key = `fo-${uid()}`;
  const replies = await Promise.all(Array.from({ length: 5 }, () => post('/api/franchise-orders', faA, orderBody(key))));
  assert.deepEqual(statuses(replies), [201, 201, 201, 201, 201], JSON.stringify(replies.map(r => r.body?.error)));
  assert.equal(new Set(replies.map(r => r.body.id)).size, 1);
  const again = await post('/api/franchise-orders', faA, orderBody(key));
  assert.equal(again.body.id, replies[0].body.id);
  assert.equal(await prisma.franchiseLedger.count({ where: { franchiseId: A.id, referenceId: again.body.orderNumber } }), 1);
  const now = (await prisma.franchise.findUniqueOrThrow({ where: { id: A.id } })).outstandingAmount;
  assert.equal(now - before, 2 * PRICE);

  // The same lines ordered on purpose, and another user's identical key, are new orders.
  const second = await post('/api/franchise-orders', faA, orderBody(`fo-${uid()}`));
  const other = await post('/api/franchise-orders', faB, orderBody(key));
  assert.equal(new Set([again.body.id, second.body.id, other.body.id]).size, 3);
  assert.equal(other.body.franchiseId, B.id);
  assert.equal((await post('/api/franchise-orders', faA, orderBody('bad key!'))).status, 400);
});

test('different orders placed together are all counted in the outstanding balance', async () => {
  const before = (await prisma.franchise.findUniqueOrThrow({ where: { id: B.id } })).outstandingAmount;
  const replies = await Promise.all(Array.from({ length: 4 }, () => post('/api/franchise-orders', faB, orderBody(`fo-${uid()}`))));
  assert.deepEqual(statuses(replies), [201, 201, 201, 201]);
  assert.equal((await prisma.franchise.findUniqueOrThrow({ where: { id: B.id } })).outstandingAmount - before, 4 * 2 * PRICE);
});

test('ERP-02: one Save creates one invoice, a new Save creates another', async () => {
  const body = invoiceBody({ idempotencyKey: `inv-${uid()}` });
  const replies = await Promise.all(Array.from({ length: 4 }, () => post('/api/sales/invoices', sa, body)));
  assert.deepEqual(statuses(replies), [201, 201, 201, 201], JSON.stringify(replies.map(r => r.body?.error)));
  assert.equal(new Set(replies.map(r => r.body.id)).size, 1);
  const again = await post('/api/sales/invoices', sa, body);
  assert.equal(again.body.id, replies[0].body.id);
  assert.equal(again.body.order.invoiceNum, replies[0].body.order.invoiceNum);
  assert.equal(again.body.fulfilmentStatus, 'PENDING');
  assert.equal(await prisma.order.count({ where: { customerName: body.customerName } }), 1);

  const next = await post('/api/sales/invoices', sa, { ...body, idempotencyKey: `inv-${uid()}` });
  assert.notEqual(next.body.id, again.body.id);
});

test('ERP-03: a franchise order becomes at most one active invoice', async () => {
  const order = await newOrder();
  const ghost = invoiceBody({ partyType: 'FRANCHISE', sourceFranchiseOrderId: '00000000-0000-4000-8000-000000000000' });
  assert.equal((await post('/api/sales/invoices', sa, ghost)).status, 404);
  assert.equal(await prisma.order.count({ where: { customerName: ghost.customerName } }), 0);
  assert.equal((await post('/api/sales/invoices', sa, franchiseInvoiceBody(order, { partyId: B.id }))).status, 400);

  const replies = await Promise.all(Array.from({ length: 3 }, () => post('/api/sales/invoices', sa, franchiseInvoiceBody(order))));
  assert.deepEqual(statuses(replies), [201, 409, 409], JSON.stringify(replies.map(r => r.body?.error)));
  assert.equal(await prisma.order.count({ where: { sourceQuotationId: order.id } }), 1);

  const invoice = replies.find(r => r.status === 201)!.body;
  assert.equal((await post(`/api/sales/invoices/${invoice.id}/cancel`, sa, {})).status, 200);
  assert.equal((await post('/api/sales/invoices', sa, franchiseInvoiceBody(order))).status, 201);

  const cancelled = await newOrder();
  await prisma.franchiseOrder.update({ where: { id: cancelled.id }, data: { status: 'CANCELLED' } });
  assert.equal((await post('/api/sales/invoices', sa, franchiseInvoiceBody(cancelled))).status, 409);
});

test('ERP-04: a franchise opens only its own order invoice', async () => {
  const order = await newOrder();
  assert.equal((await get(`/api/franchise-orders/${order.id}/invoice`, faB)).status, 403);
  assert.equal((await get(`/api/franchise-orders/${order.id}/invoice`, faA)).status, 200);
  assert.equal((await get(`/api/franchise-orders/${order.id}/invoice`, sa)).status, 200);
});

test('ERP-05/15: a branch cannot invoice from HQ stock, a franchise order or another branch\'s challan', async () => {
  const order = await newOrder();
  const count = await prisma.order.count();
  assert.equal((await post('/api/sales/invoices', faA, franchiseInvoiceBody(order))).status, 403);
  assert.equal((await post('/api/sales/invoices', faA, invoiceBody({ partyType: 'FRANCHISE', partyId: B.id }))).status, 403);
  const hqChallan = await makeChallan();
  const bChallan = await makeChallan({ sourceFranchiseId: B.id });
  for (const c of [hqChallan, bChallan]) {
    assert.equal((await post('/api/sales/invoices', faA, invoiceBody({ sourceDeliveryChallanId: c.id }))).status, 403);
    assert.equal((await post(`/api/sales/delivery-challans/${c.id}/convert-to-sale`, faA, {})).status, 403);
    assert.equal((await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: c.id } })).status, 'CLOSED');
  }
  assert.equal(await prisma.order.count(), count);
  assert.equal((await prisma.franchiseOrder.findUniqueOrThrow({ where: { id: order.id } })).status, 'PENDING');
});

test('ERP-05: challans are visible only to the sender and the receiver', async () => {
  const toA = await makeChallan({ status: 'IN_TRANSIT', franchiseId: A.id });
  const path = `/api/sales/delivery-challans/${toA.id}`;
  assert.equal((await get(path, faB)).status, 403);
  assert.equal((await get(path, faA)).status, 200);
  assert.equal((await call(srv.base, 'PATCH', path, tokenFor(faA), { notes: 'x' })).status, 403);
  assert.equal((await call(srv.base, 'DELETE', path, tokenFor(faB))).status, 403);
  assert.equal((await post(`${path}/deliver`, faB, {})).status, 403);
  assert.equal((await post('/api/sales/delivery-challan-returns', faB, { challanId: toA.id, reason: 'x', items: [] })).status, 403);

  const bOnly = await makeChallan({ status: 'IN_TRANSIT', sourceFranchiseId: B.id });
  for (const list of ['transit-stock', 'dispatch-tracking']) {
    const text = JSON.stringify((await get(`/api/sales/${list}`, faA)).body);
    assert.ok(text.includes(toA.challanNumber), `${list} shows the challan A receives`);
    assert.ok(!text.includes(bOnly.challanNumber), `${list} hides B's challan`);
    assert.ok(JSON.stringify((await get(`/api/sales/${list}`, sa)).body).includes(bOnly.challanNumber));
  }
  const bInvoice = await prisma.order.create({ data: { invoiceNum: `INV-T-${uid()}`, franchiseId: B.id, subTotal: 1, taxAmount: 0, totalAmount: 1 } });
  assert.equal((await post('/api/sales/delivery-challans', faA, { sourceInvoiceId: bInvoice.id, items: [{ productId: product.id, productName: product.name, quantity: 1 }] })).status, 403);
});

test('ERP-14: parallel conversions of one challan leave one invoice', async () => {
  const challan = await makeChallan();
  const replies = await Promise.all(Array.from({ length: 4 }, () => post('/api/sales/invoices', sa, invoiceBody({ customerName: `C14 ${challan.id}`, sourceDeliveryChallanId: challan.id }))));
  assert.deepEqual(statuses(replies), [201, 400, 400, 400], JSON.stringify(replies.map(r => r.body?.error)));
  assert.equal(await prisma.order.count({ where: { customerName: `C14 ${challan.id}` } }), 1);
  const after = await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: challan.id } });
  assert.equal(after.status, 'CONVERTED');
  assert.equal(after.convertedInvoiceId, replies.find(r => r.status === 201)!.body.id);
});

test('ERP-13: editing a sales order cannot mark it paid', async () => {
  const order = await prisma.salesOrder.create({ data: { orderNumber: `SO-T-${uid()}`, subTotal: 100, taxAmount: 0, totalAmount: 100 } });
  const edited = await call(srv.base, 'PATCH', `/api/sales/orders/${order.id}`, tokenFor(sa), { notes: 'updated', paymentStatus: 'PAID' });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(edited.body.notes, 'updated');
  assert.equal((await prisma.salesOrder.findUniqueOrThrow({ where: { id: order.id } })).paymentStatus, 'UNPAID');
});

test('ERP-16: the API log holds no customer or price values', async () => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: any[]) => { lines.push(args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')); };
  try {
    await post('/api/sales/invoices', sa, invoiceBody({ customerName: 'Secret Customer', customerPhone: '9876500001', notes: 'Private note' }));
    await get('/api/customers?search=9876500002', sa);
    await post('/api/auth/login', sa, { email: 'private@example.com', password: 'hunter2-secret' });
  } finally { console.log = original; }
  const log = lines.join('\n');
  for (const secret of ['Secret Customer', '9876500001', '9876500002', 'Private note', 'private@example.com', 'hunter2-secret']) assert.ok(!log.includes(secret), `"${secret}" was logged`);
  assert.match(log, /POST\] \/api\/sales\/invoices/);
  assert.match(log, /Body fields: .*customerPhone/);
});

test('ERP-24: parallel requests create a bin code once per warehouse', async () => {
  const warehouses = await Promise.all([1, 2].map(() => prisma.warehouse.create({ data: { name: `W ${uid()}`, nameKey: uid(), code: `W-${uid()}`, location: 'Test' } })));
  const replies = await Promise.all(Array.from({ length: 5 }, () => post(`/api/warehouse/${warehouses[0].id}/bins`, sa, { code: 'a-1' })));
  assert.equal(replies.filter(r => r.status < 300).length, 1, JSON.stringify(replies.map(r => [r.status, r.body])));
  assert.equal(await prisma.warehouseBin.count({ where: { warehouseId: warehouses[0].id, code: 'A-1' } }), 1);
  assert.ok((await post(`/api/warehouse/${warehouses[1].id}/bins`, sa, { code: 'A-1' })).status < 300);
});
