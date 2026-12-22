// A branch's own sales: every document bills the branch, takes its stock
// exactly once, and a return brings back only what was really sent.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, ensureHq, createFranchise, createUser, createAccount, balanceOf, tokenFor, startServer, call, uid } from '../helpers/fixtures';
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
const lotQty = async (id: string) => (await prisma.inventoryBatch.findUniqueOrThrow({ where: { id } })).currentQty;
const line = (p: Pack, quantity: number, extra: any = {}) => ({ productId: p.product.id, productName: p.product.name, quantity, unit: 'PC', rate: 100, price: 100, taxPercent: 5, ...extra });
const bill = async (p: Pack, c: any, quantity: number, extra: any = {}) => ok(await api('POST', '/api/sales/invoices', { franchiseId: A.id, partyType: 'CUSTOMER', customerId: c.id, partyId: c.id, pendingAllocationConfirmed: true, items: [line(p, quantity)], ...extra }), 201);
const challan = async (p: Pack, c: any, quantity: number, extra: any = {}) => ok(await api('POST', '/api/sales/delivery-challans', { customerId: c.id, status: 'IN_TRANSIT', items: [line(p, quantity)], ...extra }), 201);
/** A bill whose goods have also been dispatched. */
const sell = async (p: Pack, c: any, quantity: number) => {
  const inv = await bill(p, c, quantity);
  await challan(p, c, quantity, { sourceInvoiceId: inv.orderId });
  return inv;
};
const deliver = async (id: string) => ok(await api('POST', `/api/sales/delivery-challans/${id}/deliver`, { receivedBy: 'Guard' }));
const giveBack = (orderId: string, p: Pack, quantity: number, extra: any = {}) => api('POST', '/api/sales/returns', { posOrderId: orderId, reason: 'Damaged box', status: 'APPROVED', items: [{ productId: p.product.id, productName: p.product.name, quantity, rate: 1, condition: 'GOOD' }], ...extra });
const ledger = async (c: any) => (await prisma.customerLedger.findMany({ where: { customerId: c.id } })).reduce((s, e) => s + (e.type === 'DEBIT' ? e.amount : -e.amount), 0);

test('an Estimate turned into a sale bills the branch, its stock and its customer', async () => {
  const p = await pack(); const c = await customer();
  const est = ok(await api('POST', '/api/sales/quotations', { customerId: c.id, items: [line(p, 4)] }), 201);
  const { sale } = ok(await api('POST', `/api/sales/quotations/${est.id}/convert-to-sale`, {}), 201);
  assert.equal(sale.franchiseId, A.id);
  assert.deepEqual([await stock(p), await hqStock(p)], [16, 500]);
  assert.equal(await ledger(c), sale.totalAmount);
});

test('edits and the received amount of the Estimate conversion form reach the bill', async () => {
  const p = await pack(); const c = await customer();
  const est = ok(await api('POST', '/api/sales/quotations', { customerId: c.id, items: [line(p, 4)] }), 201);
  ok(await api('PATCH', `/api/sales/quotations/${est.id}`, { partyType: 'CUSTOMER', customerId: c.id, items: [line(p, 2)] }));
  const convert = (body: any) => api('POST', `/api/sales/quotations/${est.id}/convert-to-sale`, body);
  assert.equal((await convert({ paymentType: 'Cash', receivedAmount: 999 })).status, 400);
  assert.equal((await convert({ paymentType: 'Cheque', receivedAmount: 50 })).status, 400);
  const foreign = await createAccount(null, 0);
  assert.ok((await convert({ paymentType: 'Cash', receivedAmount: 60, sourceAccount: foreign.id })).status >= 400);
  const before = await balanceOf(cash.id);
  const { sale, invoice } = ok(await convert({ paymentType: 'Cash', receivedAmount: 60, sourceAccount: cash.id }), 201);
  assert.deepEqual([sale.totalAmount, await stock(p), await balanceOf(cash.id) - before, await ledger(c)], [210, 18, 60, 150]);
  assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: sale.id } })).paymentStatus, 'PARTIAL');
  const due = ok(await api('GET', `/api/finance/invoices/outstanding?partyType=CUSTOMER&partyId=${c.id}`));
  assert.ok(JSON.stringify(due).includes('150') && JSON.stringify(due).includes(invoice.id), JSON.stringify(due));
});

test('a Sales Order turned into a sale charges its discount once', async () => {
  const p = await pack(); const c = await customer();
  const order = ok(await api('POST', '/api/sales/orders', { customerId: c.id, items: [line(p, 2, { discountPercent: 10 })] }), 201);
  ok(await api('PATCH', `/api/sales/orders/${order.id}`, { status: 'CONFIRMED' }));
  const { sale } = ok(await api('POST', `/api/sales/orders/${order.id}/convert-to-sale`, {}), 201);
  assert.equal(sale.franchiseId, A.id);
  assert.ok(Math.abs(sale.totalAmount - order.totalAmount) < 1, `${sale.totalAmount} vs ${order.totalAmount}`);
  assert.equal(await stock(p), 18);
  assert.equal(await ledger(c), sale.totalAmount);
});

test('a Proforma turned into a sale bills the branch once and ships from its stock', async () => {
  const p = await pack(); const c = await customer();
  const pi = ok(await api('POST', '/api/sales/proforma-invoices', { customerId: c.id, items: [line(p, 3)] }), 201);
  const path = `/api/sales/proforma-invoices/${pi.id}/convert`;
  const first = await api('POST', path, {});
  assert.ok(first.status < 300, JSON.stringify(first.body));
  await api('POST', path, {});
  const orders = await prisma.order.findMany({ where: { customerId: c.id } });
  assert.deepEqual(orders.map(o => o.franchiseId), [A.id]);
  assert.equal(await stock(p), 20, 'not dispatched yet');
  await challan(p, c, 3, { sourceInvoiceId: orders[0].id });
  assert.deepEqual([await stock(p), await hqStock(p)], [17, 500]);
});

for (const via of ['invoice screen', 'convert button']) {
  test(`a delivered challan billed on the ${via} takes its stock exactly once`, async () => {
    const p = await pack(); const c = await customer();
    const dc = await challan(p, c, 5);
    await deliver(dc.id);
    assert.equal(await stock(p), 20, 'a challan alone moves no stock');
    if (via === 'invoice screen') await bill(p, c, 5, { sourceDeliveryChallanId: dc.id });
    else ok(await api('POST', `/api/sales/delivery-challans/${dc.id}/convert-to-sale`, {}));
    assert.equal(await stock(p), 15);
    assert.equal(await ledger(c), 525);
    assert.equal((await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: dc.id } })).status, 'CONVERTED');
  });
}

test('goods sent back on a challan before billing are neither billed nor added to stock', async () => {
  const p = await pack(); const c = await customer();
  const dc = await challan(p, c, 5);
  const sendBack = async (quantity: number, condition: string) => {
    const ret = ok(await api('POST', '/api/sales/delivery-challan-returns', { challanId: dc.id, reason: 'Excess', items: [{ challanItemId: dc.items[0].id, quantity }] }), 201);
    ok(await api('POST', `/api/sales/delivery-challan-returns/${ret.id}/receive`, { itemConditions: [{ returnItemId: ret.items[0].id, condition }] }));
  };
  await sendBack(1, 'GOOD');
  assert.equal(await stock(p), 20);
  await sendBack(1, 'DAMAGED');
  assert.equal(await stock(p), 19, 'a damaged pack is written off');
  await deliver(dc.id);
  const tooMany = await api('POST', '/api/sales/invoices', { franchiseId: A.id, partyType: 'CUSTOMER', customerId: c.id, partyId: c.id, sourceDeliveryChallanId: dc.id, items: [line(p, 5)] });
  assert.match(String(tooMany.body.error), /only 3 was delivered/i);
  await bill(p, c, 3, { sourceDeliveryChallanId: dc.id });
  assert.equal(await stock(p), 16);
});

test('an invoice split over two lots can be returned in full, into the same lots', async () => {
  const p = await pack([6, 6]); const c = await customer();
  const inv = await bill(p, c, 10, { items: [line(p, 10, { lotAllocations: [{ lotId: p.lots[0].id, quantity: 6 }, { lotId: p.lots[1].id, quantity: 4 }] })] });
  await challan(p, c, 10, { sourceInvoiceId: inv.orderId, items: [line(p, 6, { inventoryBatchId: p.lots[0].id }), line(p, 4, { inventoryBatchId: p.lots[1].id })] });
  assert.deepEqual([await lotQty(p.lots[0].id), await lotQty(p.lots[1].id)], [0, 2]);
  const ret = ok(await giveBack(inv.orderId, p, 10), 201);
  assert.equal(ret.refundAmount, 1050);
  assert.deepEqual([await lotQty(p.lots[0].id), await lotQty(p.lots[1].id), await stock(p)], [6, 6, 12]);
  assert.equal((await giveBack(inv.orderId, p, 1)).status, 400);
});

test('only dispatched goods can be returned, and they go back to the lot they came from', async () => {
  const p = await pack([20]); const c = await customer();
  const inv = await bill(p, c, 10);
  assert.match(String((await giveBack(inv.orderId, p, 1)).body.error), /Only 0 of 10/);
  const dc = await challan(p, c, 6, { sourceInvoiceId: inv.orderId, items: [line(p, 6, { inventoryBatchId: p.lots[0].id })] });
  assert.equal(await stock(p), 14);
  assert.match(String((await giveBack(inv.orderId, p, 7)).body.error), /Only 6 of 10/);

  // 2 come back on the challan (stock), then are credited on a sales return.
  const back = ok(await api('POST', '/api/sales/delivery-challan-returns', { challanId: dc.id, reason: 'Excess', items: [{ challanItemId: dc.items[0].id, quantity: 2 }] }), 201);
  ok(await api('POST', `/api/sales/delivery-challan-returns/${back.id}/receive`, { itemConditions: [{ returnItemId: back.items[0].id, condition: 'GOOD' }] }));
  assert.deepEqual([await stock(p), await lotQty(p.lots[0].id)], [16, 16]);
  const ret = ok(await giveBack(inv.orderId, p, 3), 201);
  assert.equal(ret.refundAmount, 315);
  assert.deepEqual([await stock(p), await lotQty(p.lots[0].id)], [17, 17], 'only the third pack is new to stock');
  const more = await api('POST', '/api/sales/delivery-challan-returns', { challanId: dc.id, reason: 'x', items: [{ challanItemId: dc.items[0].id, quantity: 4 }] });
  assert.equal(more.status, 400, JSON.stringify(more.body));
});

test('a return credit lowers what the customer owes, and no receipt can take more', async () => {
  const p = await pack(); const c = await customer();
  const inv = await sell(p, c, 10);
  const ret = ok(await giveBack(inv.orderId, p, 4), 201);
  ok(await api('POST', `/api/sales/returns/${ret.id}/refund`, { refundMethod: 'Credit Ledger' }));
  const due = ok(await api('GET', `/api/finance/invoices/outstanding?partyType=CUSTOMER&partyId=${c.id}`));
  assert.deepEqual((due.invoices || due).map((i: any) => [i.paidSoFar, i.outstanding]), [[420, 630]]);
  assert.equal(await ledger(c), 630);
  const pay = (amount: number) => api('POST', '/api/accounting/payments', { flow: 'IN', amount, method: 'CASH', sourceAccount: cash.id, entityType: 'CUSTOMER', entityId: c.id, invoiceId: inv.id, linkedDocType: 'INVOICE', linkedDocId: inv.id });
  const before = await balanceOf(cash.id);
  const replies = await Promise.all([pay(630), pay(630), pay(630)]);
  assert.equal(replies.filter(r => r.status < 300).length, 1, JSON.stringify(replies.map(r => [r.status, r.body?.error])));
  assert.equal(await balanceOf(cash.id) - before, 630);
  assert.equal((await prisma.invoice.findUniqueOrThrow({ where: { id: inv.id } })).status, 'PAID');
});

test('money collected while billing is credited to the customer once', async () => {
  const p = await pack(); const c = await customer();
  await bill(p, c, 2, { receivedAmount: 100, paymentMode: 'CASH' });
  assert.equal(await ledger(c), 110);
});

test('a return must be of items on the invoice, and a closed return stays closed', async () => {
  const p = await pack(); const other = await pack(); const c = await customer();
  const inv = await sell(p, c, 2);
  assert.match(String((await giveBack(inv.orderId, other, 1)).body.error), /not on the selected invoice/);
  const ret = ok(await giveBack(inv.orderId, p, 1, { status: 'PENDING' }), 201);
  ok(await api('PATCH', `/api/sales/returns/${ret.id}`, { status: 'REJECTED' }));
  assert.equal((await api('PATCH', `/api/sales/returns/${ret.id}`, { status: 'APPROVED' })).status, 400);
  assert.equal(await stock(p), 18);
});

test('the day can be closed after credit sales, returns, old dues and advances', async () => {
  const B = await createFranchise('D'); const fb = await createUser('FRANCHISE_ADMIN', B.id); const till = await createAccount(B.id, 0);
  const keep = [A, faA]; A = B; faA = fb;
  try {
    const p = await pack([50]); const c = await customer();
    const old = await bill(p, c, 2);
    await prisma.order.update({ where: { id: old.orderId }, data: { createdAt: new Date(Date.now() - 3 * 864e5) } });
    const a = await bill(p, c, 4); const b = await sell(p, c, 3);
    const pay = async (body: any) => { const r = await api('POST', '/api/accounting/payments', { flow: 'IN', method: 'CASH', sourceAccount: till.id, entityType: 'CUSTOMER', entityId: c.id, ...body }); assert.ok(r.status < 300, JSON.stringify(r.body)); };
    await pay({ amount: 310, allocations: [{ invoiceId: old.id, amount: 210 }, { invoiceId: a.id, amount: 100 }] });
    await pay({ amount: 50, type: 'ADVANCE' });
    const ret = ok(await giveBack(b.orderId, p, 1), 201);
    ok(await api('POST', `/api/sales/returns/${ret.id}/refund`, { refundMethod: 'Credit Ledger' }));
    const day = ok(await api('GET', '/api/pos/settlement/summary'));
    assert.deepEqual([day.grandTotal, day.collectionTotal, day.creditOutstanding, day.creditCollected, day.reconciled], [735, 360, 530, 260, true]);
  } finally { [A, faA] = keep; }
});
