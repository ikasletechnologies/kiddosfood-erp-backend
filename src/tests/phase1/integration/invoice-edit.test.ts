// Editing a saved sale invoice: totals, stock, ledger and payment status follow
// the new lines, and what already happened (dispatch, receipts) is protected.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, ensureHq, createFranchise, createUser, createAccount, tokenFor, startServer, call, uid } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';
import { InventoryService } from '../../../modules/inventory/inventory.service';

requireTestDatabase();
// Heavy logging breaks the test runner's own channel.
console.log = () => {};

let srv: { base: string; close: () => Promise<void> };
let A: any, faA: any, cash: any;

before(async () => {
  await ensureHq();
  A = await createFranchise('S');
  faA = await createUser('FRANCHISE_ADMIN', A.id);
  cash = await createAccount(A.id, 1000);
  srv = await startServer();
});
after(async () => { await srv?.close(); });

const api = (method: string, path: string, body?: any, user: any = faA) => call(srv.base, method, path, tokenFor(user), body);
const ok = (res: any, status = 200) => { assert.equal(res.status, status, JSON.stringify(res.body)); return res.body; };
const customer = (franchiseId = A.id) => prisma.customer.create({ data: { name: `Cust ${uid()}`, state: 'Tamil Nadu', phone: `9${Math.floor(1e8 + Math.random() * 9e8)}`, franchiseId } });
/** A pack the branch holds in lots of `sizes`, and HQ holds too. Customer price Rs.100 + 5%. */
async function pack(sizes = [20]) {
  const sku = `FG-${uid().toUpperCase()}-1KG`;
  const data = { name: `Pack ${sku}`, sku, category: 'FINISHED_GOOD' as const, currentStock: 0, unit: 'PC', customerPrice: 100, dealerPrice: 80, gstRate: 5, hsnCode: '1905', costPrice: 40 };
  const product = await prisma.product.create({ data: { name: data.name, sku, basePrice: 100, taxPercent: 5, productType: 'FINISHED_GOOD', category: 'FINISHED_GOOD' } });
  const hqItem = await prisma.inventoryItem.create({ data: { ...data, franchiseId: null } });
  const item = await prisma.inventoryItem.create({ data: { ...data, franchiseId: A.id } });
  const receive = (itemId: string, quantity: number, batchNumber: string) => prisma.$transaction(tx => InventoryService.recordMovement(tx, { itemId, type: 'PURCHASE_IN', quantity, referenceType: 'TEST_FIXTURE', receiveAtCost: { unitCost: 40, batchNumber } }));
  await receive(hqItem.id, 500, `HQ-${sku}`);
  for (const [i, size] of sizes.entries()) await receive(item.id, size, `B${i}-${sku}`);
  const lots = await prisma.inventoryBatch.findMany({ where: { inventoryItemId: item.id }, orderBy: { batchNumber: 'asc' } });
  return { sku, product, item, hqItem, lots };
}
type Pack = Awaited<ReturnType<typeof pack>>;
const stock = async (p: Pack) => (await prisma.inventoryItem.findUniqueOrThrow({ where: { id: p.item.id } })).currentStock;
const hqStock = async (p: Pack) => (await prisma.inventoryItem.findUniqueOrThrow({ where: { id: p.hqItem.id } })).currentStock;
const line = (p: Pack, quantity: number, extra: any = {}) => ({ productId: p.product.id, productName: p.product.name, quantity, unit: 'PC', rate: 100, price: 100, taxPercent: 5, ...extra });
const bill = async (p: Pack, c: any, quantity: number, extra: any = {}) => ok(await api('POST', '/api/sales/invoices', { franchiseId: A.id, partyType: 'CUSTOMER', customerId: c.id, partyId: c.id, pendingAllocationConfirmed: true, items: [line(p, quantity)], ...extra }), 201);
const challan = async (p: Pack, c: any, quantity: number, extra: any = {}) => ok(await api('POST', '/api/sales/delivery-challans', { customerId: c.id, status: 'IN_TRANSIT', items: [line(p, quantity)], ...extra }), 201);
const counterBill = async (p: Pack, c: any, quantity: number) => {
  ok(await api('POST', '/api/orders/checkout', {
    franchiseId: A.id, partyType: 'CUSTOMER', customerId: c.id, partyId: c.id, creditSale: true, paidAmount: 0, paymentMode: 'CASH',
    items: [{ productId: p.product.id, quantity, price: 100, taxPercent: 5 }], subTotal: 100 * quantity, taxAmount: 5 * quantity, discountAmount: 0, totalAmount: 105 * quantity,
  }), 201);
  return prisma.invoice.findFirstOrThrow({ where: { order: { customerId: c.id } } });
};
const ledger = async (c: any) => (await prisma.customerLedger.findMany({ where: { customerId: c.id } })).reduce((s, e) => s + (e.type === 'DEBIT' ? e.amount : -e.amount), 0);
const lotQty = async (id: string) => (await prisma.inventoryBatch.findUniqueOrThrow({ where: { id } })).currentQty;
const read = (id: string) => prisma.invoice.findUniqueOrThrow({ where: { id }, include: { order: { include: { orderItems: true } } } });
const forEdit = async (id: string) => ok(await api('GET', `/api/sales/invoices/${id}/edit`));
const put = (id: string, body: any, user: any = faA) => api('PUT', `/api/sales/invoices/${id}`, body, user);

test('quantity, new product and removal change totals, tax and the customer ledger; the number stays', async () => {
  const p = await pack(); const q = await pack(); const c = await customer();
  const inv = await bill(p, c, 2);
  const view = await forEdit(inv.id);
  assert.equal(view.linesLocked, null);
  assert.deepEqual([view.items[0].taxAmount, view.items[0].totalAmount], [10, 210]);
  const items = [{ id: view.items[0].id, quantity: 4, discountPct: 10 }, { productId: q.product.id, quantity: 1 }];

  const preview = ok(await api('POST', `/api/sales/invoices/${inv.id}/edit-preview`, { stamp: view.stamp, items }));
  assert.equal(preview.finalAmount, 483); // (400 - 10%) + 100, + 5%
  assert.equal((await read(inv.id)).finalAmount, 210, 'a preview saves nothing');

  ok(await put(inv.id, { stamp: view.stamp, items, notes: 'Changed' }));
  let now = await read(inv.id);
  assert.deepEqual([now.finalAmount, now.taxAmount, now.notes, now.order!.totalAmount, now.order!.invoiceNum], [483, 23, 'Changed', 483, view.invoiceNum]);
  assert.equal(now.order!.orderItems.length, 2);
  assert.equal(await ledger(c), 483);
  assert.equal(await stock(p), 20, 'stock leaves on dispatch');

  assert.equal((await put(inv.id, { stamp: view.stamp, notes: 'old screen' })).status, 409, 'a stale screen is refused');
  const added = now.order!.orderItems.find(l => l.productId === q.product.id)!;
  ok(await put(inv.id, { items: [{ id: added.id, quantity: 1 }] }));
  now = await read(inv.id);
  assert.deepEqual([now.finalAmount, now.order!.orderItems.length, await ledger(c)], [105, 1, 105]);
  assert.equal((await put(inv.id, { items: [] })).status, 400);
  assert.equal(await prisma.auditLog.count({ where: { action: 'INVOICE_EDITED', recordId: inv.id } }), 2);

  ok(await api('POST', `/api/sales/invoices/${inv.id}/cancel`));
  assert.equal(await ledger(c), 0);
  assert.equal((await put(inv.id, { notes: 'x' })).status, 409);
});

test('a line keeps the price it was billed at; notes alone change no amount', async () => {
  const p = await pack(); const c = await customer();
  const inv = await bill(p, c, 2);
  await prisma.inventoryItem.updateMany({ where: { sku: p.sku }, data: { customerPrice: 150, gstRate: 18 } });
  const before = await read(inv.id);
  ok(await put(inv.id, { notes: 'Only a note' }));
  assert.equal((await read(inv.id)).finalAmount, before.finalAmount);
  ok(await put(inv.id, { items: [{ id: before.order!.orderItems[0].id, quantity: 3 }] }));
  assert.equal((await read(inv.id)).finalAmount, 315);
});

test('the total cannot drop below what was received, and the payment status follows the total', async () => {
  const p = await pack(); const c = await customer();
  const inv = await bill(p, c, 2, { paymentType: 'CASH', paymentMode: 'CASH', receivedAmount: 210 });
  const id = (await read(inv.id)).order!.orderItems[0].id;
  const less = await put(inv.id, { items: [{ id, quantity: 1 }] });
  assert.equal(less.status, 409); assert.match(less.body.message, /already received/);
  ok(await put(inv.id, { items: [{ id, quantity: 3 }] }));
  let now = await read(inv.id);
  assert.deepEqual([now.order!.paymentStatus, now.status], ['PARTIAL', 'PARTIAL']);
  ok(await put(inv.id, { items: [{ id, quantity: 2 }] }));
  now = await read(inv.id);
  assert.deepEqual([now.order!.paymentStatus, now.status], ['PAID', 'PAID']);
});

test('what was dispatched stays billed; an increase waits for its own dispatch', async () => {
  const p = await pack(); const c = await customer();
  const inv = await bill(p, c, 5);
  await challan(p, c, 5, { sourceInvoiceId: inv.orderId });
  assert.equal(await stock(p), 15);
  const view = await forEdit(inv.id);
  assert.equal(view.items[0].dispatchedQty, 5);
  assert.equal((await put(inv.id, { items: [{ id: view.items[0].id, quantity: 4 }] })).status, 409);
  ok(await put(inv.id, { items: [{ id: view.items[0].id, quantity: 8 }] }));
  assert.equal(await stock(p), 15);
  assert.equal((await read(inv.id)).order!.inventory_deducted, false);
  await challan(p, c, 3, { sourceInvoiceId: inv.orderId });
  assert.equal(await stock(p), 12);
  assert.equal((await read(inv.id)).order!.inventory_deducted, true);
});

test('a counter bill moves its stock with the edit, and cancelling returns exactly the edited quantity', async () => {
  const p = await pack([3, 20]); const c = await customer();
  const inv = await counterBill(p, c, 5);
  assert.equal(await stock(p), 18);
  const lots = async () => (await lotQty(p.lots[0].id)) + (await lotQty(p.lots[1].id));
  const id = (await read(inv.id)).order!.orderItems[0].id;
  ok(await put(inv.id, { items: [{ id, quantity: 2 }] }));
  assert.deepEqual([await stock(p), await lots()], [21, 21]);
  assert.deepEqual([(await read(inv.id)).finalAmount, await ledger(c)], [210, 210]);
  ok(await put(inv.id, { items: [{ id, quantity: 6 }] }));
  assert.deepEqual([await stock(p), await lots(), (await read(inv.id)).order!.orderItems[0].totalCost], [17, 17, 240]);
  assert.equal((await put(inv.id, { items: [{ id, quantity: 60 }] })).status, 409, 'more than the stock');
  assert.equal(await stock(p), 17);
  ok(await api('POST', `/api/sales/invoices/${inv.id}/cancel`));
  assert.deepEqual([await stock(p), await lots(), await ledger(c)], [23, 23, 0]);
});

test('after a return only the notes can change; another branch can change nothing', async () => {
  const p = await pack(); const c = await customer();
  const inv = await counterBill(p, c, 5);
  const id = (await read(inv.id)).order!.orderItems[0].id;
  const B = await createFranchise('T'); const faB = await createUser('FRANCHISE_ADMIN', B.id);
  assert.equal((await put(inv.id, { notes: 'x' }, faB)).status, 403);
  assert.equal((await api('GET', `/api/sales/invoices/${inv.id}/edit`, undefined, faB)).status, 403);
  ok(await api('POST', '/api/sales/returns', { posOrderId: inv.orderId, reason: 'Damaged box', status: 'APPROVED', items: [{ productId: p.product.id, productName: p.product.name, quantity: 1, rate: 1, condition: 'GOOD' }] }), 201);
  assert.match((await forEdit(inv.id)).linesLocked, /returned/);
  assert.equal((await put(inv.id, { items: [{ id, quantity: 6 }] })).status, 409);
  ok(await put(inv.id, { notes: 'Box damaged' }));
  assert.equal((await read(inv.id)).notes, 'Box damaged');
});
