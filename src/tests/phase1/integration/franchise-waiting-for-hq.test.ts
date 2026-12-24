// A branch's product request reaches HQ at once, and is counted until HQ decides.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, ensureHq, createFranchise, createUser, createAccount, tokenFor, startServer, call, uid } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';
import SocketService from '../../../lib/socket';

requireTestDatabase();
console.log = () => {};
let srv: any, sa: any, A: any, fa: any, product: any;
let heard: any[] = [];
const P = '/api/franchise/product-requests';
const api = async (method: string, url: string, user: any, status: number, body?: any) => {
  const res = await call(srv.base, method, url, tokenFor(user), body);
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const waiting = () => api('GET', '/api/franchise/waiting-for-hq', sa, 200);

before(async () => {
  await ensureHq();
  sa = await createUser('SUPER_ADMIN', null);
  A = await createFranchise('Waiting');
  fa = await createUser('FRANCHISE_ADMIN', A.id);
  product = await prisma.product.create({ data: { name: `Pack ${uid()}`, sku: `FG-${uid().toUpperCase()}`, basePrice: 100, taxPercent: 5, productType: 'FINISHED_GOOD', category: 'FINISHED_GOOD' } });
  await prisma.inventoryItem.create({ data: { name: product.name, sku: product.sku, category: 'FINISHED_GOOD', currentStock: 0, unit: 'PC', customerPrice: 100, franchisePrice: 60, gstRate: 5, franchiseId: null } });
  (SocketService as any).notify = (event: string, franchiseId: string, payload: any) => { heard.push({ event, franchiseId, payload }); };
  srv = await startServer();
});
after(async () => { await srv?.close(); });

test('a request is announced, counted while it waits, and gone once decided', async () => {
  const start = await waiting();
  const ask = () => api('POST', P, fa, 201, { products: [{ productId: product.id, productName: product.name, unit: 'PC', requestedQuantity: 5 }] });
  const [one, two, three] = [await ask(), await ask(), await ask()];
  let now = await waiting();
  assert.equal(now.requests, start.requests + 3);
  assert.equal(now.latest.length <= 5, true);
  assert.deepEqual([now.latest[0].kind, now.latest[0].id, now.latest[0].franchise, now.latest[0].items], ['REQUEST', three.id, A.name, [{ name: product.name, quantity: 5 }]]);
  await api('GET', '/api/franchise/waiting-for-hq', fa, 403);

  await api('PATCH', `${P}/${one.id}/reject`, sa, 200, { rejectionReason: 'No stock' });
  await api('PATCH', `${P}/${two.id}/cancel`, fa, 200, {});
  await api('PATCH', `${P}/${three.id}/approve`, sa, 200, {});
  now = await waiting();
  assert.deepEqual([now.requests, now.orders], [start.requests, start.orders + 1]);
  assert.equal(now.latest[0].kind, 'ORDER');

  assert.deepEqual(heard.map(h => h.event), ['product-request:created', 'product-request:created', 'product-request:created', 'product-request:rejected', 'product-request:cancelled', 'new-franchise-order', 'product-request:approved']);
  assert.ok(heard.every(h => h.franchiseId === A.id));
  assert.deepEqual(heard[0].payload.franchise, { id: A.id, name: A.name });
  assert.equal(heard[3].payload.rejectionReason, 'No stock');
  assert.equal(heard[5].payload.fromRequest, true);
});

test('a request is saved even when the message cannot be sent', async () => {
  (SocketService as any).notify = () => { throw new Error('socket down'); };
  await api('POST', P, fa, 201, { products: [{ productId: product.id, unit: 'PC', requestedQuantity: 1 }] });
});

test('a branch payment is announced to HQ and waits until HQ confirms it, then the branch is told', async () => {
  (SocketService as any).notify = (event: string, franchiseId: string, payload: any) => { heard.push({ event, franchiseId, payload }); };
  const branchCash = await createAccount(A.id, 1000), hqCash = await createAccount((await ensureHq()).id, 0);
  const place = async () => (await prisma.franchiseOrder.create({ data: { orderNumber: `FO-T-${uid()}`, franchiseId: A.id, status: 'DELIVERED', totalAmount: 100, items: { create: [{ productId: product.id, quantity: 1, unitPrice: 100, totalAmount: 100 }] } } as any }));
  const start = await waiting();
  const order = await place();
  heard = [];
  const pay = (body: any, user: any, status = 200) => api('POST', `/api/franchise-orders/${order.id}/payment`, user, status, body);
  await pay({ amount: 40, accountId: branchCash.id, requestId: 'one' }, fa);
  await pay({ amount: 40, accountId: branchCash.id, requestId: 'one' }, fa); // the same click again
  await pay({ amount: 60, accountId: branchCash.id, requestId: 'two' }, fa);
  await pay({ amount: 5, accountId: branchCash.id, requestId: 'three' }, fa, 400);
  const paid = () => heard.filter(h => h.event === 'franchise-payment').map(h => [h.franchiseId === A.id, h.payload.step, h.payload.amount, h.payload.number, h.payload.franchise.name]);
  assert.deepEqual(paid(), [[true, 'PAID', 40, order.orderNumber, A.name], [true, 'PAID', 60, order.orderNumber, A.name]]);
  let now = await waiting();
  assert.equal(now.payments, start.payments + 1, 'one line per order');
  assert.deepEqual([now.latest[0].kind, now.latest[0].id, now.latest[0].number, now.latest[0].franchise, now.latest[0].amount], ['PAYMENT', order.id, order.orderNumber, A.name, 100]);

  await pay({ amount: 100, accountId: hqCash.id }, sa);
  assert.deepEqual(paid()[2], [true, 'RECEIVED', 100, order.orderNumber, A.name]);
  now = await waiting();
  assert.equal(now.payments, start.payments);

  // A message that cannot be sent never undoes the payment.
  (SocketService as any).notify = () => { throw new Error('socket down'); };
  const other = await place();
  await api('POST', `/api/franchise-orders/${other.id}/payment`, fa, 200, { amount: 100, accountId: branchCash.id });
  assert.equal((await waiting()).payments, start.payments + 1);
});
