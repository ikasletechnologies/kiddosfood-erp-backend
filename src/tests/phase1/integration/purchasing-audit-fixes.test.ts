// Regression tests for docs/purchasing-audit (PUR-01 ... PUR-34, frontend repo).
// Each one failed, or showed the fault, before the fix.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, ensureHq, createUser, createFranchise, tokenFor, startServer, call, createStockedItem, createAccount, balanceOf, auditCount, uid } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';
import { InventoryService } from '../../../modules/inventory/inventory.service';
import { purchaseBusinessDate } from '../../../modules/procurement/purchase-dates';

requireTestDatabase();

let srv: { base: string; close: () => Promise<void> };
let sa: any, token: string, account: any;
const day = 86400000;
const expiry = new Date(Date.now() + 300 * day).toISOString();

before(async () => {
  await ensureHq();
  sa = await createUser('SUPER_ADMIN', null);
  token = tokenFor(sa);
  srv = await startServer();
  account = await createAccount(null, 10_000_000);
});
after(async () => { await srv?.close(); });

const api = (method: string, path: string, body?: unknown, as = token) => call(srv.base, method, path, as, body);
async function ok(promise: Promise<{ status: number; body: any }>) {
  const res = await promise;
  assert.ok(res.status < 300, `${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}
async function refused(promise: Promise<{ status: number; body: any }>, status: number, message?: RegExp) {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  if (message) assert.match(res.body.error || res.body.message, message);
  return res.body;
}
const newVendor = () => prisma.vendor.create({ data: { name: `Vendor ${uid()}`, contact: '0', status: 'ACTIVE', state: 'Tamil Nadu' } });
const material = (unit = 'PC') => prisma.inventoryItem.create({ data: { name: `Mat ${uid()}`, sku: `M-${uid()}`, category: 'RAW_MATERIAL', currentStock: 0, unit } });
const orderBody = (vendorId: string, m: any, quantity: number, price = 10, extra: Record<string, unknown> = {}) => ({
  vendorId, expectedDeliveryDate: purchaseBusinessDate(), items: [{ inventoryItemId: m.id, quantity, price, gstRate: 5, unit: (extra.unit as string) || m.unit }], ...extra,
});
const order = (vendorId: string, m: any, quantity: number, price = 10, extra: Record<string, unknown> = {}) => ok(api('POST', '/api/purchase-orders', orderBody(vendorId, m, quantity, price, extra)));
const receive = (po: any, receivedQty: number, extra: Record<string, unknown> = {}, line: Record<string, unknown> = {}) =>
  api('POST', `/api/purchase-orders/${po.id}/grns`, { items: [{ poItemId: po.poItems[0].id, receivedQty, expDate: expiry, ...line }], ...extra });
const billOf = (grnId: string) => prisma.vendorInvoice.findFirstOrThrow({ where: { grnId } });
const billNow = async (id: string) => (await ok(api('GET', '/api/vendor-invoices?franchiseId=all'))).find((b: any) => b.id === id);
const poNow = (id: string) => prisma.procurementOrder.findUniqueOrThrow({ where: { id } });
const owed = async (vendorId: string) => (await ok(api('GET', `/api/vendors/${vendorId}`))).balance;
const pay = (vendorId: string, body: Record<string, unknown>) => api('POST', `/api/vendors/${vendorId}/payment`, { accountId: account.id, paymentMode: 'CASH', note: 'test', ...body });
const cancelPayment = (id: string) => api('POST', `/api/accounting/payments/${id}/cancel`, { reason: 'test' });

/** A received and billed order. 100 x ₹10 + 5% = ₹1,050. */
async function billed(quantity = 100, ordered = quantity) {
  const vendor = await newVendor(), m = await material(), po = await order(vendor.id, m, ordered);
  const { grn } = await ok(receive(po, quantity));
  return { vendor, m, po, grn, bill: await billOf(grn.id) };
}

/** Open bills, the orders and the ledger must tell one story (no unbilled advance in these cases). */
async function agree(vendorId: string) {
  const bills = (await ok(api('GET', `/api/vendor-invoices?franchiseId=all&vendorId=${vendorId}`)));
  const open = bills.reduce((s: number, b: any) => s + b.outstanding, 0);
  assert.ok(Math.abs(open - Math.max(0, await owed(vendorId))) < 0.011, `open bills ${open}, ledger ${await owed(vendorId)}`);
  for (const b of bills) assert.equal(b.status === 'PAID', b.outstanding < 0.01, `${b.invoiceNumber} ${b.status} ${b.outstanding}`);
  const ledger = await ok(api('GET', `/api/vendors/${vendorId}/ledger`));
  if (ledger.length) assert.ok(Math.abs(ledger[0].runningBalance - await owed(vendorId)) < 0.011, 'last running balance is the balance');
}

test('PUR-01: an order whose goods are already billed cannot be billed again', async () => {
  const vendor = await newVendor(), m = await material(), po = await order(vendor.id, m, 100);
  await refused(api('POST', '/api/vendor-invoices', { vendorId: vendor.id, poId: po.id, amount: 1050 }), 409, /No goods have been received/);
  const first = await ok(receive(po, 40));
  // One delivery: the vendor's number goes on the bill that GRN made.
  const same = await ok(api('POST', '/api/vendor-invoices', { vendorId: vendor.id, poId: po.id, invoiceNumber: 'V-100', amount: 1 }));
  assert.equal(same.id, (await billOf(first.grn.id)).id);
  await ok(receive(po, 60));
  await refused(api('POST', '/api/vendor-invoices', { vendorId: vendor.id, poId: po.id, invoiceNumber: 'V-101', amount: 1050 }), 409, /already has a bill/);
  assert.equal(await prisma.vendorInvoice.count({ where: { poId: po.id } }), 2);
  assert.equal(await owed(vendor.id), 1050);
});

test('PUR-01: a hand-typed bill for goods that came in on a GRN needs a confirmation', async () => {
  const { vendor } = await billed();
  const typed = { vendorId: vendor.id, invoiceNumber: 'HAND-1', amount: 1050, items: [{ itemName: 'Goods', quantity: 100, price: 10 }] };
  const warning = await refused(api('POST', '/api/vendor-invoices', typed), 409, /may be the same purchase/);
  assert.equal(warning.code, 'POSSIBLE_DUPLICATE_BILL');
  assert.equal(await owed(vendor.id), 1050);
  assert.equal(await prisma.procurementOrder.count({ where: { vendorId: vendor.id } }), 1, 'no DPO left behind');
  const confirmed = await ok(api('POST', '/api/vendor-invoices', { ...typed, confirmDuplicate: true }));
  assert.equal(confirmed.amount, 1050);
  assert.equal(await owed(vendor.id), 2100);
  await refused(api('POST', '/api/vendor-invoices', { vendorId: vendor.id, amount: 0 }), 400, /greater than zero/);
  await agree(vendor.id);
});

test('PUR-02 / PUR-32: payments at the same moment cannot pay a bill twice', async () => {
  const { vendor, po, bill } = await billed();
  const before = await balanceOf(account.id);
  const tries = await Promise.all([1, 2, 3, 4].map(() => pay(vendor.id, { amount: 1050, vendorInvoiceId: bill.id })));
  assert.equal(tries.filter(r => r.status < 300).length, 1, JSON.stringify(tries.map(r => r.body?.error)));
  for (const r of tries.filter(r => r.status >= 300)) assert.match(r.body.error, /exceeds the outstanding balance/);
  assert.equal(await balanceOf(account.id), before - 1050);
  assert.equal(await owed(vendor.id), 0);
  assert.equal((await poNow(po.id)).status, 'CLOSED');
  // The finance screen's own route is held to the same limit.
  await refused(api('POST', '/api/accounting/payments', { amount: 5, flow: 'OUT', method: 'CASH', sourceAccount: account.id, entityType: 'VENDOR', entityId: vendor.id, vendorInvoiceId: bill.id }), 400, /outstanding/);

  const again = await billed();
  const key = `double-${uid()}`;
  const double = await Promise.all([1, 2, 3].map(() => pay(again.vendor.id, { amount: 500, vendorInvoiceId: again.bill.id, idempotencyKey: key })));
  for (const r of double) assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(new Set(double.map(r => r.body.id)).size, 1, 'one payment, returned to all three');
  assert.equal(await owed(again.vendor.id), 550);
  await agree(vendor.id);
  await agree(again.vendor.id);
});

test('PUR-03: a payment without a bill settles the oldest bills, and cancelling it opens them again', async () => {
  const vendor = await newVendor(), m = await material(), po = await order(vendor.id, m, 100);
  const one = await billOf((await ok(receive(po, 50))).grn.id), two = await billOf((await ok(receive(po, 50))).grn.id);
  const payment = await ok(pay(vendor.id, { amount: 725 }));
  assert.deepEqual([(await billNow(one.id)).outstanding, (await billNow(one.id)).status], [0, 'PAID']);
  assert.equal((await billNow(two.id)).outstanding, 325);
  await refused(pay(vendor.id, { amount: 525, vendorInvoiceId: one.id }), 400, /exceeds/);
  const open = await poNow(po.id);
  assert.deepEqual([open.paid, open.balance, open.status, open.paymentStatus], [725, 325, 'RECEIVED', 'PARTIAL']);
  await agree(vendor.id);
  await ok(cancelPayment(payment.id));
  assert.deepEqual([(await billNow(one.id)).outstanding, (await billNow(two.id)).outstanding], [525, 525]);
  assert.equal((await poNow(po.id)).paid, 0);
  await agree(vendor.id);
});

test('PUR-03: paying from the order screen pays that order\'s bills, then keeps the rest for the order', async () => {
  const vendor = await newVendor(), m = await material(), other = await order(vendor.id, m, 10), po = await order(vendor.id, m, 100);
  const otherBill = await billOf((await ok(receive(other, 10))).grn.id);
  const first = await billOf((await ok(receive(po, 20))).grn.id), second = await billOf((await ok(receive(po, 20))).grn.id);
  const paid = await ok(pay(vendor.id, { amount: 600, referenceId: po.id, type: 'INVOICE_LINKED', idempotencyKey: `po-${uid()}` }));
  assert.equal(paid.splitPayments.length, 3);
  assert.deepEqual([(await billNow(first.id)).outstanding, (await billNow(second.id)).outstanding, (await billNow(otherBill.id)).outstanding], [0, 0, 105]);
  const now = await poNow(po.id);
  assert.deepEqual([now.paid, now.balance, now.advanceApplied], [600, 450, 180], '₹180 is kept for the goods still to come');
  // The kept part pays the next delivery's bill by itself.
  const third = await billOf((await ok(receive(po, 60))).grn.id);
  assert.equal((await billNow(third.id)).outstanding, 450);
  await refused(pay(vendor.id, { amount: 451, referenceId: po.id }), 400, /exceeds/);
  await ok(pay(vendor.id, { amount: 450, referenceId: po.id }));
  assert.equal((await poNow(po.id)).status, 'CLOSED');
  await agree(vendor.id);
});

test('PUR-04: a bill is paid only to its own vendor', async () => {
  const a = await billed(), b = await billed();
  await refused(pay(a.vendor.id, { amount: 100, vendorInvoiceId: b.bill.id }), 400, /does not belong to this vendor/);
  await refused(pay(a.vendor.id, { amount: 100, referenceId: b.po.id }), 400, /does not belong to this vendor/);
  await refused(api('POST', '/api/accounting/payments', { amount: 100, flow: 'OUT', method: 'CASH', sourceAccount: account.id, entityType: 'VENDOR', entityId: a.vendor.id, vendorInvoiceId: b.bill.id }), 400);
  assert.deepEqual([await owed(a.vendor.id), await owed(b.vendor.id)], [1050, 1050]);
  await refused(pay(a.vendor.id, { amount: -5 }), 400, /greater than zero/);
});

test('PUR-05 / PUR-31: the vendor\'s own number and date go on the GRN\'s bill; "inv-1 " is "INV-1"', async () => {
  const a = await billed();
  const saved = await ok(api('POST', '/api/vendor-invoices', { vendorId: a.vendor.id, poId: a.po.id, grnId: a.grn.id, invoiceNumber: '  INV-SAME ', billDate: purchaseBusinessDate(), paymentType: 'CREDIT', amount: 1050 }));
  assert.deepEqual([saved.id, saved.invoiceNumber, saved.amount, saved.paymentType], [a.bill.id, 'INV-SAME', 1050, 'CREDIT']);
  const row = await prisma.vendorLedger.findFirstOrThrow({ where: { invoiceId: a.bill.id, referenceType: 'PURCHASE' } });
  assert.equal(row.referenceId, 'INV-SAME');
  assert.equal(await auditCount('PURCHASE_BILL', 'VENDOR_DETAILS_UPDATED', a.bill.id), 1);
  // "Auto" from the form keeps the number it has.
  assert.equal((await ok(api('POST', '/api/vendor-invoices', { vendorId: a.vendor.id, grnId: a.grn.id, invoiceNumber: 'Auto', amount: 1050 }))).invoiceNumber, 'INV-SAME');

  const po = await order(a.vendor.id, a.m, 7), { grn } = await ok(receive(po, 7));
  await refused(api('POST', '/api/vendor-invoices', { vendorId: a.vendor.id, grnId: grn.id, invoiceNumber: 'inv-same ', amount: 1 }), 409, /already entered/);
  await refused(api('POST', '/api/vendor-invoices', { vendorId: a.vendor.id, invoiceNumber: 'inv-SAME', amount: 33 }), 409, /already entered/);
  await refused(api('POST', '/api/vendor-invoices', { vendorId: a.vendor.id, grnId: grn.id, billDate: new Date(Date.now() + 3 * day).toISOString(), amount: 1 }), 400, /future/);
  // Amounts of a posted bill still cannot be changed this way.
  await refused(api('POST', '/api/vendor-invoices', { vendorId: a.vendor.id, grnId: grn.id, discountAmount: 20, amount: 1 }), 400, /already posted/);
});

test('PUR-08: nobody can mark a bill paid without a payment', async () => {
  const { bill } = await billed();
  assert.equal((await api('PATCH', `/api/vendor-invoices/${bill.id}/status`, { status: 'PAID' })).status, 404);
  assert.equal((await billNow(bill.id)).status, 'PENDING');
});

test('PUR-10: draft orders in PC, NOS and PACKET can be edited; wrong units are still refused', async () => {
  const vendor = await newVendor();
  for (const [stock, unit] of [['PC', 'NOS'], ['NOS', 'PACKET'], ['PACKET', 'PC'], ['PC', 'PC'], ['KG', 'G']]) {
    const m = await material(stock);
    const po = await order(vendor.id, m, 10, 10, { status: 'DRAFT', unit });
    const edited = await ok(api('PATCH', `/api/purchase-orders/${po.id}`, { items: [{ inventoryItemId: m.id, quantity: 12, price: 10, gstRate: 5, unit }] }));
    assert.equal(edited.totalAmount, 126, `${unit} of ${stock}`);
    await refused(api('PATCH', `/api/purchase-orders/${po.id}`, { items: [{ inventoryItemId: m.id, quantity: 12, price: 10, gstRate: 5, unit: stock === 'KG' ? 'PC' : 'KG' }] }), 400, /Unit mismatch/);
  }
});

test('PUR-07 / PUR-11: running balance is added up from the rows, and returned goods are not owed', async () => {
  const { vendor, m, po, bill } = await billed();
  await ok(pay(vendor.id, { amount: 500, vendorInvoiceId: bill.id }));
  const ret = await ok(api('POST', '/api/purchase/returns', { vendorId: vendor.id, procurementOrderId: po.id, reason: 'Damaged', items: [{ itemName: m.name, quantity: 10, unit: 'PC', rate: 1 }] }));
  await ok(api('PATCH', `/api/purchase/returns/${ret.id}`, { status: 'COMPLETED' }));
  const row = await billNow(bill.id);
  assert.deepEqual([row.returnedAmount, row.outstanding, await owed(vendor.id)], [105, 445, 445]);
  await refused(pay(vendor.id, { amount: 550, vendorInvoiceId: bill.id }), 400, /exceeds the outstanding balance of ₹445/);
  const inDetail = (await ok(api('GET', `/api/vendors/${vendor.id}`))).invoices.find((b: any) => b.id === bill.id);
  assert.deepEqual([inDetail.outstanding, inDetail.paid], [445, 500]);
  assert.equal((await ok(api('GET', `/api/purchase-orders/${po.id}`))).actualBalanceDue, 445);
  await ok(pay(vendor.id, { amount: 445, vendorInvoiceId: bill.id }));
  assert.deepEqual([(await billNow(bill.id)).status, (await poNow(po.id)).status, (await poNow(po.id)).paymentStatus], ['PAID', 'CLOSED', 'PAID']);
  await agree(vendor.id);
});

test('PUR-12: the inspection route that changed posted stock is closed', async () => {
  const { grn, m } = await billed();
  const item = await prisma.goodsReceiptItem.findFirstOrThrow({ where: { grnId: grn.id } });
  await prisma.goodsReceiptItem.update({ where: { id: item.id }, data: { qcStatus: 'PENDING' } });
  assert.equal((await api('POST', '/api/qc/inspect', { grnItemId: item.id, approvedQty: 100, rejectedQty: 0, actionTaken: 'APPROVE' })).status, 410);
  assert.equal(await InventoryService.computeStock(m.id), 100);
});

test('PUR-16: goods bought in G and stocked in KG can be returned in full, at the right rate', async () => {
  const vendor = await newVendor(), m = await material('KG'), po = await order(vendor.id, m, 2000, 0.5, { unit: 'G' });
  await ok(receive(po, 2000));
  const [listed] = await ok(api('GET', `/api/vendors/${vendor.id}/returnable-materials`));
  assert.deepEqual([listed.availableQty, listed.unit, listed.rate], [2, 'KG', 500]);
  const body = (quantity: number) => ({ vendorId: vendor.id, procurementOrderId: po.id, reason: 'Damaged', items: [{ itemName: m.name, quantity, unit: 'KG', rate: 1 }] });
  await refused(api('POST', '/api/purchase/returns', body(2.5)), 400, /only 2 KG/);
  const ret = await ok(api('POST', '/api/purchase/returns', body(2)));
  assert.equal(ret.refundAmount, 1000);
  await ok(api('PATCH', `/api/purchase/returns/${ret.id}`, { status: 'COMPLETED' }));
  assert.equal(await InventoryService.computeStock(m.id), 0);
  assert.equal(await owed(vendor.id), 0);
  await agree(vendor.id);
});

test('PUR-15: creating, editing and approving orders and bills, and payments, are in the audit log', async () => {
  const vendor = await newVendor(), m = await material(), po = await order(vendor.id, m, 10, 10, { status: 'DRAFT' });
  await ok(api('PATCH', `/api/purchase-orders/${po.id}`, { notes: 'changed', status: 'APPROVED' }));
  const approved = await ok(api('PATCH', `/api/purchase-orders/${po.id}/approve`));
  assert.equal(approved.approvedBy, sa.id, 'the real user, not a fixed text');
  for (const action of ['CREATED', 'UPDATED', 'STATUS_APPROVED']) assert.equal(await auditCount('PURCHASE_ORDER', action, po.id), 1, action);
  const bill = await billOf((await ok(receive(po, 10))).grn.id);
  const payment = await ok(pay(vendor.id, { amount: 50, vendorInvoiceId: bill.id }));
  assert.equal(await auditCount('VENDOR_PAYMENT', 'PAYMENT_RECORDED', payment.id), 1);
  assert.equal(payment.createdBy, sa.email);
  const typed = await ok(api('POST', '/api/vendor-invoices', { vendorId: vendor.id, amount: 77 }));
  assert.equal(await auditCount('PURCHASE_BILL', 'CREATED', typed.id), 1);
  assert.equal(typed.amount, 77, 'total kept when only the total is sent');
});

test('PUR-17: a short-closed order owes only its bills and closes when they are paid', async () => {
  const { vendor, po, bill } = await billed(40, 100);
  await ok(api('PATCH', `/api/purchase-orders/${po.id}/short-close`, { reason: 'Vendor out of stock' }));
  assert.equal((await poNow(po.id)).balance, 420);
  await ok(pay(vendor.id, { amount: 420, vendorInvoiceId: bill.id }));
  const done = await poNow(po.id);
  assert.deepEqual([done.status, done.balance], ['CLOSED', 0]);
  // A later advance stays an advance.
  await ok(pay(vendor.id, { amount: 300, type: 'ADVANCE' }));
  assert.equal((await ok(api('GET', `/api/vendors/${vendor.id}`))).advance, 300);
  assert.equal((await poNow(po.id)).paid, 420);
});

test('PUR-18: a GRN date is between the order date and today, and the bill takes it', async () => {
  const vendor = await newVendor(), m = await material(), po = await order(vendor.id, m, 100);
  await prisma.procurementOrder.update({ where: { id: po.id }, data: { createdAt: new Date(Date.now() - 20 * day) } });
  await refused(receive(po, 10, { receivedAt: '2020-01-01T06:30:00.000Z' }), 400, /before the Purchase Order date/);
  await refused(receive(po, 10, { receivedAt: new Date(Date.now() + 2 * day).toISOString() }), 400, /future/);
  const at = new Date(Date.now() - 10 * day);
  const { grn } = await ok(receive(po, 10, { receivedAt: at.toISOString() }));
  assert.equal((await billOf(grn.id)).billDate!.getTime(), at.getTime());
  await ok(receive(po, 10, { receivedAt: `${purchaseBusinessDate()}T06:30:00.000Z` })); // today, as the screen sends it
});

test('PUR-19: the three-way match passes a correct bill, names a price change, and leaves a paid bill paid', async () => {
  const vendor = await newVendor(), m = await material(), po = await order(vendor.id, m, 100, 10, { discountAmount: 50, freightCost: 20 });
  const part = await billOf((await ok(receive(po, 40))).grn.id);
  const good = await ok(api('POST', `/api/vendor-invoices/${part.id}/match`));
  assert.deepEqual([good.status, good.matchResult.differences], ['MATCHED', []]);
  const dearer = await billOf((await ok(receive(po, 60, {}, { price: 12, priceOverrideReason: 'Rate revised' }))).grn.id);
  const bad = await ok(api('POST', `/api/vendor-invoices/${dearer.id}/match`));
  assert.equal(bad.status, 'MISMATCH');
  assert.match(bad.matchResult.differences[0], /received at ₹12, ordered at ₹10/);
  await ok(pay(vendor.id, { amount: dearer.amount, vendorInvoiceId: dearer.id }));
  assert.equal((await ok(api('POST', `/api/vendor-invoices/${dearer.id}/match`))).status, 'PAID');
});

test('PUR-20: after an advance the order keeps its vendor and cannot fall below what was paid', async () => {
  const vendor = await newVendor(), other = await newVendor(), m = await material(), po = await order(vendor.id, m, 100);
  await ok(api('PATCH', `/api/purchase-orders/${po.id}/advance`, { amount: 500, accountId: account.id, paymentMode: 'CASH' }));
  await refused(api('PATCH', `/api/purchase-orders/${po.id}`, { vendorId: other.id }), 409, /vendor cannot be changed/);
  await refused(api('PATCH', `/api/purchase-orders/${po.id}`, { items: [{ inventoryItemId: m.id, quantity: 10, price: 10, gstRate: 5, unit: 'PC' }] }), 409, /already paid/);
  const kept = await prisma.procurementOrder.findUniqueOrThrow({ where: { id: po.id }, include: { poItems: true } });
  assert.deepEqual([kept.vendorId, kept.totalAmount, kept.poItems[0].quantity], [vendor.id, 1050, 100]);
  await ok(api('PATCH', `/api/purchase-orders/${po.id}`, { items: [{ inventoryItemId: m.id, quantity: 60, price: 10, gstRate: 5, unit: 'PC' }] }));
});

test('PUR-21: an adjustment needs a positive amount, a reason and a Super Admin', async () => {
  const { vendor, bill } = await billed();
  const adjust = (body: any, as = token) => api('POST', `/api/vendors/${vendor.id}/adjustment`, body, as);
  await refused(adjust({ amount: -100, type: 'DEBIT', note: 'Wrong rate' }), 400);
  await refused(adjust({ amount: 100, type: 'DEBIT' }), 400, /reason/);
  await refused(adjust({ amount: 100, type: 'GIFT', note: 'Wrong rate' }), 400);
  const branch = await createFranchise('A');
  assert.equal((await adjust({ amount: 100, type: 'DEBIT', note: 'Wrong rate' }, tokenFor(await createUser('FRANCHISE_ADMIN', branch.id)))).status, 403);
  assert.equal(await owed(vendor.id), 1050);
  const row = await ok(adjust({ amount: 50, type: 'DEBIT', note: 'Wrong rate' }));
  assert.deepEqual([row.balanceAfterTransaction, await auditCount('VENDOR_LEDGER', 'ADJUSTED', row.id)], [1000, 1]);
  assert.equal((await billNow(bill.id)).outstanding, 1000);
  await agree(vendor.id);
});

test('PUR-22: a return reduces the bill its goods came in on', async () => {
  const vendor = await newVendor(), m = await material(), po = await order(vendor.id, m, 100);
  const first = await billOf((await ok(receive(po, 50))).grn.id), second = await ok(receive(po, 50));
  const lot = await prisma.inventoryBatch.findFirstOrThrow({ where: { goodsReceiptItem: { grnId: second.grn.id } } });
  const ret = await ok(api('POST', '/api/purchase/returns', { vendorId: vendor.id, procurementOrderId: po.id, reason: 'Damaged', items: [{ itemName: m.name, quantity: 10, unit: 'PC', rate: 1, inventoryBatchId: lot.id }] }));
  await ok(api('PATCH', `/api/purchase/returns/${ret.id}`, { status: 'COMPLETED' }));
  await ok(api('PATCH', `/api/purchase/returns/${ret.id}`, { status: 'COMPLETED' })); // repeated: posts nothing more
  assert.equal((await billNow(first.id)).outstanding, 525);
  assert.equal((await billNow((await billOf(second.grn.id)).id)).outstanding, 420);
  await agree(vendor.id);
});

test('PUR-27: a fully prepaid order closes when its last goods arrive', async () => {
  const vendor = await newVendor(), m = await material();
  const po = await order(vendor.id, m, 100, 10, { paymentTerms: 'ADVANCE_100', advancePayment: { amount: 1050, accountId: account.id, paymentMode: 'CASH' } });
  await ok(receive(po, 40));
  assert.equal((await poNow(po.id)).status, 'PARTIALLY_RECEIVED');
  await ok(receive(po, 60));
  const done = await poNow(po.id);
  assert.deepEqual([done.status, done.paid, done.balance, done.paymentStatus], ['CLOSED', 1050, 0, 'PAID']);
  await agree(vendor.id);
});

test('PUR-32: two returns at once cannot both claim the same goods', async () => {
  const { vendor, m, po, grn } = await billed();
  const lot = await prisma.inventoryBatch.findFirstOrThrow({ where: { goodsReceiptItem: { grnId: grn.id } } });
  const ask = () => api('POST', '/api/purchase/returns', { vendorId: vendor.id, procurementOrderId: po.id, reason: 'Damaged', items: [{ itemName: m.name, quantity: 80, unit: 'PC', rate: 1, inventoryBatchId: lot.id }] });
  const both = await Promise.all([ask(), ask()]);
  assert.deepEqual(both.map(r => r.status < 300).sort(), [false, true], JSON.stringify(both.map(r => r.body)));
});

test('PUR-34: opening the ledger never charges the vendor for goods rejected at receipt', async () => {
  const vendor = await newVendor(), m = await material(), po = await order(vendor.id, m, 100);
  await ok(receive(po, 100, {}, { acceptedQty: 90, rejectedQty: 10, rejectionReason: 'Broken' }));
  const ret = await prisma.purchaseReturn.findFirstOrThrow({ where: { vendorId: vendor.id, returnSource: 'GRN_REJECTION' } });
  await prisma.purchaseReturn.update({ where: { id: ret.id }, data: { status: 'COMPLETED' } });
  assert.equal(await owed(vendor.id), 945);
  await ok(api('GET', `/api/vendors/${vendor.id}/ledger`));
  assert.equal(await owed(vendor.id), 945);
  assert.equal(await prisma.vendorLedger.count({ where: { vendorId: vendor.id, referenceType: 'RETURN' } }), 0);
  await agree(vendor.id);
});

test('deliveries, payments and returns for one vendor at the same time leave books that agree', async () => {
  const vendor = await newVendor(), m = await material(), orders = await Promise.all([1, 2, 3].map(() => order(vendor.id, m, 100)));
  const first = await billOf((await ok(receive(orders[0], 100))).grn.id);
  const results = await Promise.all([
    receive(orders[1], 60), receive(orders[2], 30), receive(orders[1], 40),
    pay(vendor.id, { amount: 300, vendorInvoiceId: first.id }), pay(vendor.id, { amount: 200 }), pay(vendor.id, { amount: 100, referenceId: orders[2].id }),
    api('PATCH', `/api/purchase-orders/${orders[2].id}/advance`, { amount: 50, accountId: account.id, paymentMode: 'CASH' }),
    api('POST', '/api/purchase/returns', { vendorId: vendor.id, procurementOrderId: orders[0].id, reason: 'Damaged', items: [{ itemName: m.name, quantity: 5, unit: 'PC', rate: 1 }] }),
  ]);
  for (const r of results) assert.ok(r.status < 300, `${r.status} ${JSON.stringify(r.body)}`);
  await ok(api('PATCH', `/api/purchase/returns/${results[7].body.id}`, { status: 'COMPLETED' }));
  // 1050 + 1050 + 315 billed, 650 paid, 52.50 returned.
  assert.equal(await owed(vendor.id), 1712.5);
  const ledger = await ok(api('GET', `/api/vendors/${vendor.id}/ledger`));
  assert.equal(ledger[0].runningBalance, 1712.5);
});
