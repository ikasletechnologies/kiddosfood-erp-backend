// A purchase bill typed without an order keeps what the Purchase Order form asks.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, ensureHq, createFranchise, createUser, tokenFor, startServer, call, uid } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';
import { purchaseBusinessDate } from '../../../modules/procurement/purchase-dates';

requireTestDatabase();
let srv: { base: string; close: () => Promise<void> };
let token: string;
const post = (body: any, as = token) => call(srv.base, 'POST', '/api/vendor-invoices', as, body);
const vendorOf = (franchiseId: string | null = null) => prisma.vendor.create({ data: { name: `Vendor ${uid()}`, contact: '0', status: 'ACTIVE', state: 'Tamil Nadu', franchiseId } });
const day = (offset: number) => purchaseBusinessDate(new Date(Date.now() + offset * 86400000));

before(async () => { await ensureHq(); token = tokenFor(await createUser('SUPER_ADMIN', null)); srv = await startServer(); });
after(async () => { await srv.close(); await prisma.$disconnect(); });

test('every field is stored and comes back with the bill; stock does not move', async () => {
  const vendor = await vendorOf();
  const warehouse = await prisma.warehouse.create({ data: { name: `WH ${uid()}`, nameKey: uid() } });
  const item = await prisma.inventoryItem.create({ data: { name: `Mixer ${uid()}`, sku: uid(), category: 'FINISHED_GOOD', unit: 'PC', currentStock: 3 } });
  const res = await post({
    vendorId: vendor.id, invoiceNumber: 'V-1', billDate: day(-2), amount: 1050, subtotal: 1000, taxAmount: 50,
    purchaseType: 'FINISHED_GOODS', poDate: day(-9), expectedDeliveryDate: day(4), paymentTerms: 'NET_30', warehouseId: warehouse.id,
    internalNotes: ' Bought outside ', vendorNotes: 'No returns',
    items: [{ inventoryItemId: item.id, name: item.name, hsnCode: ' 21069099 ', qty: 10, unit: 'PCS', rate: 100, taxPct: 5 }],
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const list = await call(srv.base, 'GET', `/api/vendor-invoices?franchiseId=all&vendorId=${vendor.id}`, token);
  const bill = list.body[0], po = bill.procurementOrder;
  assert.deepEqual([bill.amount, bill.warehouseId], [1050, warehouse.id]);
  assert.deepEqual([po.purchaseType, po.paymentTerms, po.warehouseId, po.internalNotes, po.vendorNotes], ['FINISHED_GOODS', 'NET_30', warehouse.id, 'Bought outside', 'No returns']);
  assert.deepEqual([po.createdAt, po.expectedDeliveryDate].map(d => purchaseBusinessDate(new Date(d))), [day(-9), day(4)]);
  assert.deepEqual([po.items[0].hsnCode, po.items[0].inventoryItemId], ['21069099', item.id]);
  assert.equal((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock, 3);
});

test('without them a bill saves as before, dated by its own bill date', async () => {
  const vendor = await vendorOf();
  assert.equal((await post({ vendorId: vendor.id, amount: 77, billDate: day(-5) })).status, 201);
  const po = await prisma.procurementOrder.findFirstOrThrow({ where: { vendorId: vendor.id } });
  assert.deepEqual([po.purchaseType, po.paymentTerms, po.expectedDeliveryDate, purchaseBusinessDate(po.createdAt)], ['RAW_MATERIAL', 'IMMEDIATE', null, day(-5)]);
});

test('wrong values are refused and nothing is saved', async () => {
  const vendor = await vendorOf();
  for (const extra of [{ items: [{ name: 'X', hsnCode: '123' }] }, { poDate: day(2) }, { poDate: '2026-02-31' }, { purchaseType: 'GOLD' }, { paymentTerms: 'LATER' }]) {
    assert.equal((await post({ vendorId: vendor.id, amount: 10, ...extra })).status, 400, JSON.stringify(extra));
  }
  assert.equal(await prisma.procurementOrder.count({ where: { vendorId: vendor.id } }), 0);
});

test("a branch cannot bill finished goods, nor use another branch's warehouse", async () => {
  const A = await createFranchise('AA'), B = await createFranchise('BB');
  const as = tokenFor(await createUser('FRANCHISE_ADMIN', A.id));
  const vendor = await vendorOf(A.id);
  const theirs = await prisma.warehouse.create({ data: { name: `WH ${uid()}`, nameKey: uid(), primaryForFranchises: { connect: { id: B.id } } } });
  assert.equal((await post({ vendorId: vendor.id, amount: 10, purchaseType: 'FINISHED_GOODS' }, as)).status, 400);
  assert.ok([403, 404].includes((await post({ vendorId: vendor.id, amount: 10, warehouseId: theirs.id }, as)).status));
  assert.ok([403, 404].includes((await post({ vendorId: vendor.id, amount: 10, warehouseId: theirs.id })).status));
  assert.equal(await prisma.vendorInvoice.count({ where: { vendorId: vendor.id } }), 0);
});

const billOf = (id: string) => prisma.vendorInvoice.findUniqueOrThrow({ where: { id } });
const typed = async (vendor: any, extra: any = {}) => {
  const res = await post({ vendorId: vendor.id, amount: 1050, subtotal: 999.6, taxAmount: 50, ...extra });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
};

test('the round-off is part of the bill: what is saved, owed and shown is the same', async () => {
  const vendor = await vendorOf();
  const bill = await billOf((await typed(vendor, { roundOff: 0.4 })).id);
  assert.deepEqual([bill.amount, bill.roundOff, bill.subtotal, bill.taxAmount], [1050, 0.4, 999.6, 50]);
  assert.equal((await prisma.vendorLedger.findFirstOrThrow({ where: { invoiceId: bill.id } })).amount, 1050);
  const less = await billOf((await typed(vendor, { amount: 1049, subtotal: 999.3, roundOff: -0.3 })).id);
  assert.equal(less.amount, 1049);
  for (const roundOff of [5, -0.9, 'x']) assert.equal((await post({ vendorId: vendor.id, amount: 60, roundOff })).status, 400);
});

test("the place of supply is stored, and with the vendor's state decides CGST + SGST or IGST", async () => {
  const { resolveSellerState, canonicalState } = await import('../../../utils/gst-tax.util');
  const ours = canonicalState(await resolveSellerState(null)) || 'Tamil Nadu';
  const other = ours === 'Kerala' ? 'Karnataka' : 'Kerala';
  const near = await prisma.vendor.create({ data: { name: `V ${uid()}`, contact: '0', status: 'ACTIVE', state: ours } });
  const far = await prisma.vendor.create({ data: { name: `V ${uid()}`, contact: '0', status: 'ACTIVE', state: other } });
  const of = async (vendor: any, stateOfSupply: string) => {
    const b = await billOf((await typed(vendor, { stateOfSupply })).id);
    return [b.stateOfSupply, b.cgst, b.sgst, b.igst];
  };
  assert.deepEqual(await of(near, ours), [ours, 25, 25, 0]);
  assert.deepEqual(await of(far, ours), [ours, 0, 0, 50]);
  assert.deepEqual(await of(far, other), [other, 25, 25, 0]);
  assert.equal((await post({ vendorId: near.id, amount: 60, stateOfSupply: 'Coimbatore' })).status, 400);
});

test("a bill's file is kept in the database and only its own branch or HQ opens it", async () => {
  const A = await createFranchise('AA'), B = await createFranchise('BB');
  const a = tokenFor(await createUser('FRANCHISE_ADMIN', A.id)), b = tokenFor(await createUser('FRANCHISE_ADMIN', B.id));
  const bill = await typed(await vendorOf(A.id));
  const file = { entityType: 'VENDOR_BILL', entityId: bill.id, kind: 'DOCUMENT', fileName: 'bill.pdf', mimeType: 'application/pdf', dataBase64: Buffer.from('%PDF-1.4 bill').toString('base64') };
  const send = (as: string) => call(srv.base, 'POST', '/api/attachments', as, file);
  const list = async (as: string) => (await call(srv.base, 'GET', `/api/attachments?entityType=VENDOR_BILL&entityId=${bill.id}`, as)).body;
  assert.equal((await send(token)).status, 200); // HQ
  assert.equal((await send(a)).status, 200);
  assert.equal((await send(b)).status, 403);
  assert.deepEqual([(await list(token)).length, (await list(a)).length, (await list(b)).length], [2, 2, 0]);
  const id = (await list(a))[0].id;
  assert.equal((await call(srv.base, 'GET', `/api/attachments/${id}/file`, b)).status, 404);
  assert.equal(Buffer.from((await prisma.attachment.findUniqueOrThrow({ where: { id } })).data).toString(), '%PDF-1.4 bill');
});
