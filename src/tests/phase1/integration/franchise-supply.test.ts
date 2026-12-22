// HQ -> franchise supply: goods leave HQ once, the branch receives exactly what
// it was billed, and a payment on the order or its invoice settles both.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, ensureHq, createFranchise, createUser, createAccount, balanceOf, tokenFor, startServer, call, uid } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';
import { InventoryService } from '../../../modules/inventory/inventory.service';

requireTestDatabase();
// Heavy logging breaks the test runner's own channel.
console.log = () => {};

let srv: { base: string; close: () => Promise<void> };
let hq: any, A: any, sa: any, faA: any, warehouse: any, branchCash: any, hqCash: any;
const EXPIRY = new Date(Date.now() + 200 * 864e5);

before(async () => {
  hq = await ensureHq();
  const name = `A store ${uid()}`;
  warehouse = await prisma.warehouse.create({ data: { name, nameKey: name.toLowerCase() } });
  A = await createFranchise('A');
  await prisma.franchise.update({ where: { id: A.id }, data: { primaryWarehouseId: warehouse.id } });
  sa = await createUser('SUPER_ADMIN', null);
  faA = await createUser('FRANCHISE_ADMIN', A.id);
  branchCash = await createAccount(A.id, 100000);
  hqCash = await createAccount(hq.id, 0);
  srv = await startServer();
});
after(async () => { await srv?.close(); });

const api = (method: string, path: string, user: any, body?: any) => call(srv.base, method, path, tokenFor(user), body);
const ok = (res: any, status = 200) => { assert.equal(res.status, status, JSON.stringify(res.body)); return res.body; };

/** A pack at HQ in two lots: 50 at Rs.40, then 50 at Rs.45. */
async function pack() {
  const sku = `FG-${uid().toUpperCase()}-1KG`;
  const item = await prisma.inventoryItem.create({ data: { name: `Pack ${sku}`, sku, category: 'FINISHED_GOOD', currentStock: 0, unit: 'PC', franchiseId: null, franchisePrice: 100, customerPrice: 150, dealerPrice: 120, gstRate: 18, hsnCode: '1905', costPrice: 40 } });
  for (const [batchNumber, unitCost, age] of [['L1', 40, 20], ['L2', 45, 10]] as const) {
    await prisma.$transaction(tx => InventoryService.recordMovement(tx, { itemId: item.id, type: 'PURCHASE_IN', quantity: 50, referenceType: 'TEST_FIXTURE', receiveAtCost: { unitCost, batchNumber: `${batchNumber}-${sku}`, mfgDate: new Date(Date.now() - age * 864e5), expDate: EXPIRY } }));
  }
  const product = await prisma.product.create({ data: { name: item.name, sku, basePrice: 100, taxPercent: 18, productType: 'FINISHED_GOOD', category: 'FINISHED_GOOD' } });
  const lots = await prisma.inventoryBatch.findMany({ where: { inventoryItemId: item.id }, orderBy: { createdAt: 'asc' } });
  return { sku, item, product, lots };
}
const place = async (p: any, quantity: number) => ok(await api('POST', '/api/franchise-orders', faA, { orderType: 'STOCK', items: [{ productId: p.product.id, quantity }] }), 201);
const move = (id: string, status: string, user: any = sa) => api('PATCH', `/api/franchise-orders/${id}/status`, user, { status });
const billBody = (p: any, order: any, quantity: number, line: any = {}) => ({
  franchiseId: hq.id, partyType: 'FRANCHISE', partyId: A.id, stateOfSupply: 'Tamil Nadu', sourceFranchiseOrderId: order.id, pendingAllocationConfirmed: true,
  items: [{ productId: p.product.id, productName: p.product.name, quantity, unit: 'PC', price: 100, ...line }],
});
const hqStock = async (p: any) => (await prisma.inventoryItem.findUniqueOrThrow({ where: { id: p.item.id } })).currentStock;
const lotQty = async (id: string) => (await prisma.inventoryBatch.findUniqueOrThrow({ where: { id } })).currentQty;
const branchItem = (p: any) => prisma.inventoryItem.findFirstOrThrow({ where: { sku: p.sku, franchiseId: A.id }, include: { inventoryBatches: true } });
const owed = async () => (await prisma.franchise.findUniqueOrThrow({ where: { id: A.id } })).outstandingAmount;

test('approve, bill, dispatch, receive: HQ stock falls once and the branch gets what was billed', async () => {
  const p = await pack();
  const order = await place(p, 10);
  ok(await move(order.id, 'APPROVED'));
  // HQ sends 8, from the second lot.
  const bill = ok(await api('POST', '/api/sales/invoices', sa, billBody(p, order, 8, { lotAllocations: [{ lotId: p.lots[1].id, quantity: 8 }] })), 201);
  assert.equal(await hqStock(p), 100, 'the invoice moves no stock');

  ok(await move(order.id, 'DISPATCHED'));
  assert.equal(await hqStock(p), 92);
  assert.deepEqual([await lotQty(p.lots[0].id), await lotQty(p.lots[1].id)], [50, 42], 'the billed lot is the one sent');

  ok(await move(order.id, 'DELIVERED', faA));
  const got = await branchItem(p);
  assert.equal(got.currentStock, 8);
  assert.deepEqual([got.gstRate, got.hsnCode, got.customerPrice, got.dealerPrice], [18, '1905', 150, 120]);
  assert.equal(got.inventoryBatches.length, 1);
  const lot = got.inventoryBatches[0];
  assert.deepEqual([lot.warehouseId, lot.currentQty, lot.unitCost, lot.batchNumber], [warehouse.id, 8, 45, p.lots[1].batchNumber]);
  assert.equal(lot.expDate?.getTime(), EXPIRY.getTime(), 'HQ expiry, not an invented one');
  assert.equal((await prisma.invoice.findUniqueOrThrow({ where: { id: bill.id } })).finalAmount, 944);
});

test('an order billed before it is approved holds its stock, and cannot be billed beyond HQ stock', async () => {
  const p = await pack();
  const order = await place(p, 60);
  assert.equal((await api('POST', '/api/sales/invoices', sa, billBody(p, order, 101))).status, 400);
  assert.equal((await prisma.franchiseOrder.findUniqueOrThrow({ where: { id: order.id } })).status, 'PENDING');
  ok(await api('POST', '/api/sales/invoices', sa, billBody(p, order, 60)), 201);
  const held = await prisma.inventoryReservation.findUniqueOrThrow({ where: { franchiseOrderId: order.id }, include: { allocations: true } });
  assert.equal(held.allocations.reduce((s, a) => s + a.reservedQty, 0), 60);
  // The held stock is not available to the next order.
  const other = await place(p, 50);
  assert.notEqual((await move(other.id, 'APPROVED')).status, 200);
  ok(await move(order.id, 'DISPATCHED'));
  assert.equal(await hqStock(p), 40);
});

test('an invoice that had already issued stock does not issue it again at dispatch', async () => {
  const p = await pack();
  const order = await place(p, 10);
  const bill = ok(await api('POST', '/api/sales/invoices', sa, billBody(p, order, 10)), 201);
  // As the old code left it: the sale took the goods when it was billed.
  await prisma.$transaction(tx => InventoryService.recordMovement(tx, { itemId: p.item.id, type: 'SALES_OUT', quantity: -10, referenceType: 'ORDER', referenceId: bill.orderId }));
  assert.equal(await hqStock(p), 90);
  ok(await move(order.id, 'DISPATCHED'));
  assert.equal(await hqStock(p), 90);
});

test('a branch payment settles the order and its invoice; clicking twice pays once', async () => {
  const p = await pack();
  const start = await owed();
  const cash = await balanceOf(branchCash.id);
  const order = await place(p, 10);
  const bill = ok(await api('POST', '/api/sales/invoices', sa, billBody(p, order, 10)), 201);
  assert.equal(await owed() - start, 1180);

  for (const amount of [-5, 0, 'abc']) assert.notEqual((await api('POST', `/api/franchise-orders/${order.id}/payment`, faA, { amount, accountId: branchCash.id })).status, 200, String(amount));
  ok(await api('POST', `/api/franchise-orders/${order.id}/payment`, faA, { amount: 180, accountId: branchCash.id }));
  ok(await api('POST', `/api/franchise-orders/${order.id}/payment`, sa, { accountId: hqCash.id }));
  const part = await prisma.franchiseOrder.findUniqueOrThrow({ where: { id: order.id } });
  assert.equal(part.paymentStatus, 'PARTIAL', 'confirming a part payment does not make the order paid');
  const due = ok(await api('GET', `/api/finance/invoices/outstanding?partyType=FRANCHISE&partyId=${A.id}`, sa));
  assert.equal((due.data || due.invoices || due).find((i: any) => i.id === bill.id).outstanding, 1000);

  const clicks = await Promise.all([1, 2, 3].map(() => api('POST', `/api/franchise-orders/${order.id}/payment`, faA, { accountId: branchCash.id })));
  assert.deepEqual(clicks.map(c => c.status).filter(s => s === 200).length, 1, JSON.stringify(clicks.map(c => c.body)));
  assert.equal(cash - await balanceOf(branchCash.id), 1180);
  assert.equal((await prisma.invoice.findUniqueOrThrow({ where: { id: bill.id } })).status, 'PAID');
  assert.equal(await owed(), start);

  const hqBefore = await balanceOf(hqCash.id);
  const confirms = await Promise.all([1, 2, 3].map(() => api('POST', `/api/franchise-orders/${order.id}/payment`, sa, { accountId: hqCash.id })));
  assert.equal(confirms.filter(c => c.status === 200).length, 1);
  assert.equal(await balanceOf(hqCash.id) - hqBefore, 1000);

  // Nothing is left to collect on the invoice either.
  const again = await api('POST', '/api/accounting/payments', sa, { amount: 10, flow: 'IN', sourceAccount: hqCash.id, method: 'CASH', invoiceId: bill.id, entityType: 'FRANCHISE', entityId: A.id });
  assert.notEqual(again.status, 201, JSON.stringify(again.body));
});

test('money HQ receives on the invoice also settles the order, and cancelling it reopens both', async () => {
  const p = await pack();
  const start = await owed();
  const order = await place(p, 10);
  const bill = ok(await api('POST', '/api/sales/invoices', sa, billBody(p, order, 10)), 201);
  const paid = await api('POST', '/api/accounting/payments', sa, { amount: 1180, flow: 'IN', sourceAccount: hqCash.id, method: 'CASH', invoiceId: bill.id, entityType: 'FRANCHISE', entityId: A.id, franchiseId: hq.id });
  assert.ok(paid.status < 300, JSON.stringify(paid.body));
  assert.equal(await owed(), start);
  const seen = ok(await api('GET', `/api/franchise-orders/${order.id}`, faA));
  assert.deepEqual([seen.paymentStatus, seen.balanceDue], ['PAID', 0]);
  assert.notEqual((await api('POST', `/api/franchise-orders/${order.id}/payment`, faA, { accountId: branchCash.id })).status, 200, 'no second charge');

  const id = (await prisma.payment.findFirstOrThrow({ where: { invoiceId: bill.id } })).id;
  ok(await api('POST', `/api/accounting/payments/${id}/cancel`, sa, {}));
  assert.equal(await owed() - start, 1180);
  assert.equal((await prisma.franchiseOrder.findUniqueOrThrow({ where: { id: order.id } })).paymentStatus, 'UNPAID');
});

test('a billed order is cancelled only after its invoice, and the branch then owes nothing for it', async () => {
  const p = await pack();
  const start = await owed();
  const order = await place(p, 10);
  // Billed lower than ordered: the invoice reduces the debt.
  const bill = ok(await api('POST', '/api/sales/invoices', sa, billBody(p, order, 5)), 201);
  assert.equal(await owed() - start, 590);
  assert.equal((await move(order.id, 'CANCELLED')).status, 409);
  const cancelled = await api('POST', `/api/sales/invoices/${bill.id}/cancel`, sa, {});
  assert.ok(cancelled.status < 300, JSON.stringify(cancelled));
  ok(await move(order.id, 'CANCELLED'));
  assert.equal(await owed(), start);
  assert.equal(await hqStock(p), 100);
  assert.equal(await prisma.inventoryReservation.count({ where: { franchiseOrderId: order.id, status: 'ACTIVE' } }), 0);
});

test('order quantities are whole, positive packs', async () => {
  const p = await pack();
  for (const quantity of [0, -2, 1.5]) {
    const res = await api('POST', '/api/franchise-orders', faA, { orderType: 'REQUEST', items: [{ productId: p.product.id, quantity }] });
    assert.ok(res.status >= 400, `${quantity}: ${res.status}`);
  }
});
