// Goods sold to a franchise on a direct sale invoice reach its stock when the
// challan is delivered, and HQ and the franchise are told at every step.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, ensureHq, createUser, createFranchise, tokenFor, startServer, call, uid } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';
import SocketService from '../../../lib/socket';
import { InventoryService } from '../../../modules/inventory/inventory.service';

requireTestDatabase();
console.log = () => {};

let srv: { base: string; close: () => Promise<void> };
let hq: any, admin: any, branch: any, other: any, branchAdmin: any, otherAdmin: any;
let heard: any[] = [];
const expiry = new Date('2035-06-30T00:00:00.000Z');

before(async () => {
  hq = await ensureHq();
  admin = await createUser('SUPER_ADMIN', null);
  branch = await createFranchise('Buyer');
  other = await createFranchise('Other');
  branchAdmin = await createUser('FRANCHISE_ADMIN', branch.id);
  otherAdmin = await createUser('FRANCHISE_ADMIN', other.id);
  (SocketService as any).notify = (event: string, franchiseId: string, payload: any) => { heard.push([event, franchiseId, payload.status, payload.franchise?.name]); };
  srv = await startServer();
});
after(async () => { await srv?.close(); });
beforeEach(() => { heard = []; });

const api = (user: any, method: string, path: string, body?: unknown) => call(srv.base, method, path, tokenFor(user), body);
const ok = (r: any, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };

async function invoiced(quantity = 4) {
  const sku = `FG-${uid().toUpperCase()}`;
  const product = await prisma.product.create({ data: { name: sku, sku, basePrice: 100, taxPercent: 5, productType: 'FINISHED_GOOD', category: 'FINISHED_GOOD' } });
  const item = await prisma.inventoryItem.create({ data: { name: sku, sku, category: 'FINISHED_GOOD', currentStock: 0, unit: 'PC', customerPrice: 100, franchisePrice: 70, basePrice: 100, gstRate: 5, hsnCode: '1905', costPrice: 40, franchiseId: null } });
  await prisma.$transaction(tx => InventoryService.recordMovement(tx, { itemId: item.id, type: 'PURCHASE_IN', quantity: 10, referenceType: 'TEST_FIXTURE', receiveAtCost: { unitCost: 40, batchNumber: `B-${sku}`, lotNumber: `L-${sku}`, expDate: expiry } }));
  const invoice = ok(await api(admin, 'POST', '/api/sales/invoices', {
    franchiseId: hq.id, partyType: 'FRANCHISE', partyId: branch.id, paymentType: 'CREDIT', stateOfSupply: 'Tamil Nadu',
    items: [{ productId: product.id, productName: product.name, quantity, unit: 'PC' }],
  }), 201);
  const send = async (qty: number, status = 'IN_TRANSIT') => ok(await api(admin, 'POST', '/api/sales/delivery-challans', {
    sourceInvoiceId: invoice.orderId, sourceFranchiseId: hq.id, franchiseId: branch.id, status, items: [{ productId: product.id, productName: product.name, quantity: qty, unit: 'PC' }],
  }), 201);
  const branchItem = () => prisma.inventoryItem.findFirst({ where: { sku, franchiseId: branch.id } }) as any;
  const stock = async () => [(await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock, (await branchItem())?.currentStock || 0];
  return { sku, product, invoice, send, branchItem, stock };
}
const deliver = (user: any, id: string) => api(user, 'POST', `/api/sales/delivery-challans/${id}/deliver`, {});
const incoming = async (user: any, id: string) => ok(await api(user, 'GET', '/api/sales/incoming-challans')).find((c: any) => c.id === id);

test('the franchise sees the challan, receives it once, and gets the same lot', async () => {
  const g = await invoiced(4);
  assert.deepEqual(await g.stock(), [10, 0]);
  const dc = await g.send(4);
  assert.deepEqual(await g.stock(), [6, 0]);
  const listed = await incoming(branchAdmin, dc.id);
  assert.deepEqual([listed.status, listed.items[0].quantity, listed.franchise.name], ['IN_TRANSIT', 4, branch.name]);
  assert.ok(listed.invoiceNum);
  assert.equal(await incoming(otherAdmin, dc.id), undefined);
  assert.equal((await deliver(otherAdmin, dc.id)).status, 403);

  const results = await Promise.all([1, 2, 3].map(() => deliver(branchAdmin, dc.id)));
  assert.deepEqual(results.map(r => r.status), [200, 200, 200]);
  assert.deepEqual(await g.stock(), [6, 4]);
  const item = await g.branchItem();
  assert.deepEqual([item.hsnCode, item.gstRate, item.customerPrice, item.unit], ['1905', 5, 100, 'PC']);
  const lots = await prisma.inventoryBatch.findMany({ where: { inventoryItemId: item.id } });
  assert.deepEqual(lots.map(l => [l.lotNumber, l.expDate?.toISOString(), l.unitCost, l.currentQty]), [[`L-${g.sku}`, expiry.toISOString(), 40, 4]]);
  assert.equal((await incoming(branchAdmin, dc.id)).status, 'CLOSED');
  assert.deepEqual(heard.filter(h => h[0] === 'franchise-challan-updated'), [
    ['franchise-challan-updated', branch.id, 'IN_TRANSIT', branch.name], ['franchise-challan-updated', branch.id, 'CLOSED', branch.name],
  ]);
});

test('part deliveries, a draft sent later and HQ marking it delivered each add their own quantity', async () => {
  const g = await invoiced(5);
  const first = await g.send(2);
  const second = await g.send(3, 'DRAFT');
  assert.equal(await incoming(branchAdmin, second.id), undefined);
  ok(await api(admin, 'PATCH', `/api/sales/delivery-challans/${second.id}`, { status: 'IN_TRANSIT' }));
  assert.deepEqual(await g.stock(), [5, 0]);
  ok(await deliver(admin, first.id));
  assert.deepEqual(await g.stock(), [5, 2]);
  ok(await api(admin, 'PATCH', `/api/sales/delivery-challans/${second.id}`, { status: 'CLOSED' }));
  assert.deepEqual(await g.stock(), [5, 5]);
});

test('a cancelled challan adds nothing to the franchise', async () => {
  const g = await invoiced(4);
  const dc = await g.send(4);
  ok(await api(admin, 'PATCH', `/api/sales/delivery-challans/${dc.id}`, { status: 'CANCELLED' }));
  assert.deepEqual(await g.stock(), [10, 0]);
});

const giveBack = async (dc: any, quantity: number) => {
  const ret = ok(await api(admin, 'POST', '/api/sales/delivery-challan-returns', { challanId: dc.id, reason: 'Damaged', items: [{ challanItemId: dc.items[0].id, quantity }] }), 201);
  return () => api(admin, 'POST', `/api/sales/delivery-challan-returns/${ret.id}/receive`, { itemConditions: [{ returnItemId: ret.items[0].id, condition: 'GOOD' }] });
};

test('goods sent back before and after the receipt leave the right stock on both sides', async () => {
  const g = await invoiced(6);
  const dc = await g.send(6);
  const early = await giveBack(dc, 1);
  ok(await deliver(branchAdmin, dc.id));
  assert.deepEqual(await g.stock(), [4, 5]);
  ok(await early());
  assert.deepEqual(await g.stock(), [5, 5]);
  const late = await giveBack(dc, 2);
  ok(await late()); ok(await late());
  assert.deepEqual(await g.stock(), [7, 3]);
  // Sold on meanwhile: it cannot come back.
  const item = await g.branchItem();
  await prisma.$transaction(tx => InventoryService.stockOut({ itemId: item.id, quantity: 3, type: 'WASTE_OUT', referenceType: 'TEST_FIXTURE' } as any, tx as any));
  const gone = await (await giveBack(dc, 1))();
  assert.equal(gone.status, 400, JSON.stringify(gone.body));
  assert.deepEqual(await g.stock(), [7, 0]);
});

test('a franchise order still adds its goods once and tells both sides at each step', async () => {
  const g = await invoiced(1);
  const order = ok(await api(branchAdmin, 'POST', '/api/franchise-orders', { franchiseId: branch.id, orderType: 'STOCK', items: [{ productId: g.product.id, quantity: 2 }] }), 201);
  heard = [];
  for (const status of ['APPROVED', 'DISPATCHED']) ok(await api(admin, 'PATCH', `/api/franchise-orders/${order.id}/status`, { status }));
  ok(await api(branchAdmin, 'PATCH', `/api/franchise-orders/${order.id}/status`, { status: 'DELIVERED' }));
  assert.deepEqual(await g.stock(), [8, 2]);
  assert.deepEqual(heard.map(h => [h[0], h[1], h[2]]), ['APPROVED', 'DISPATCHED', 'DELIVERED'].map(s => ['franchise-order-updated', branch.id, s]));
});

test('goods from HQ give the branch a purchase order and receipt copy, without moving stock or money again', async () => {
  const g = await invoiced(3);
  const receipts = async (user: any, q = '') => ok(await api(user, 'GET', `/api/franchise/hq-receipts?pageSize=100${q}`));
  const order = ok(await api(branchAdmin, 'POST', '/api/franchise-orders', { franchiseId: branch.id, orderType: 'STOCK', items: [{ productId: g.product.id, quantity: 2 }] }), 201);
  for (const status of ['APPROVED', 'DISPATCHED']) ok(await api(admin, 'PATCH', `/api/franchise-orders/${order.id}/status`, { status }));
  assert.equal((await receipts(branchAdmin)).items.some((r: any) => r.id === order.id), false, 'nothing before the branch confirms');
  ok(await api(branchAdmin, 'PATCH', `/api/franchise-orders/${order.id}/status`, { status: 'DELIVERED' }));
  const dc = await g.send(3);
  ok(await deliver(branchAdmin, dc.id));

  const state = async () => JSON.stringify([await g.stock(), (await prisma.franchise.findUniqueOrThrow({ where: { id: branch.id } })).outstandingAmount, await prisma.procurementOrder.count(), await prisma.goodsReceipt.count(), await prisma.stockMovement.count()]);
  const before = await state();
  const list = await receipts(branchAdmin);
  assert.equal(await state(), before);

  const fromOrder = list.items.find((r: any) => r.id === order.id);
  assert.deepEqual([fromOrder.receiptNumber, fromOrder.purchaseOrderNumber, fromOrder.branch.name, fromOrder.items[0].sku, fromOrder.items[0].quantity],
    [`GRN-${order.orderNumber}`, order.orderNumber, branch.name, g.sku, 2]);
  assert.ok(fromOrder.receivedBy);
  const fromChallan = list.items.find((r: any) => r.id === dc.id);
  assert.deepEqual([fromChallan.receiptNumber, fromChallan.purchaseOrderNumber, fromChallan.invoiceNum, fromChallan.items[0].quantity], [`GRN-${dc.challanNumber}`, null, g.invoice.invoiceNum || fromChallan.invoiceNum, 3]);

  // A later change to the order (a payment) must not move the receipt date.
  await prisma.franchiseOrder.update({ where: { id: order.id }, data: { paymentStatus: 'PAID' } });
  assert.equal((await receipts(branchAdmin)).items.find((r: any) => r.id === order.id).receivedAt, fromOrder.receivedAt);

  assert.equal((await receipts(otherAdmin)).total, 0);
  assert.equal((await receipts(otherAdmin, `&franchiseId=${branch.id}`)).total, 0, 'a branch cannot ask for another branch');
  assert.equal((await receipts(admin, `&franchiseId=${branch.id}`)).total, list.total);
  assert.deepEqual((await receipts(branchAdmin, `&search=${order.orderNumber}`)).items.map((r: any) => r.id), [order.id]);
});
