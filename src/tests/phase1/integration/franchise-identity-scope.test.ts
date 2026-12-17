import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, ensureHq, createFranchise, createUser, tokenFor, startServer, call, uid } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';
import { resolveSellerState } from '../../../utils/gst-tax.util';

requireTestDatabase();
console.log = () => {};

const KERALA = '32ABCDE1234F1Z5';
const PASSWORD = 'Passw0rd!x';
let srv: { base: string; close: () => Promise<void> };
let sa: any, A: any, faA: any, faB: any, B: any;
const api = (method: string, url: string, user: any, body?: any) => call(srv.base, method, url, user ? tokenFor(user) : undefined as any, body);
const ok = (res: any, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};

before(async () => {
  await ensureHq();
  sa = await createUser('SUPER_ADMIN', null);
  A = await createFranchise('FR-A');
  B = await createFranchise('FR-B');
  faA = await createUser('FRANCHISE_ADMIN', A.id);
  faB = await createUser('FRANCHISE_ADMIN', B.id);
  srv = await startServer();
});
after(async () => { await srv?.close(); });

test('1. production, recipes and receiving stock against a PO are HQ only', async () => {
  const id = uid();
  for (const url of ['/api/production/history', '/api/production/batches-all', '/api/production/batches-pending-qc', '/api/production/packagings', '/api/production/cartons', '/api/production/costing-settings', '/api/production/recalls', `/api/production/${id}`, '/api/recipes']) {
    assert.equal((await api('GET', url, faA)).status, 403, url);
  }
  for (const url of [`/api/grn/from-po/${id}`, '/api/purchase/requisitions', '/api/production/batch', `/api/production/batches/${id}/recall/block-sales`]) {
    assert.equal((await api('POST', url, faA, {})).status, 403, url);
  }
  ok(await api('GET', '/api/production/history', sa));
  // The branch's own lots and expiry dates stay readable, without HQ's recipe.
  const product = await prisma.product.create({ data: { name: `Pack ${uid()}`, sku: `FG-${uid().toUpperCase()}`, basePrice: 100, productType: 'FINISHED_GOOD', category: 'FINISHED_GOOD' } });
  const lot = (franchiseId: string) => prisma.productBatch.create({ data: { batchCode: `B-${uid()}`, productId: product.id, franchiseId, quantity: 5, expiryDate: new Date('2028-01-01') } as any });
  const own = await lot(A.id);
  await lot(B.id);
  const seen = ok(await api('GET', '/api/production/batches', faA));
  assert.deepEqual(seen.map((b: any) => [b.id, b.production]), [[own.id, null]]);
});

test('2. a branch can write stock down but never up', async () => {
  const item = await prisma.inventoryItem.create({ data: { name: `Pack ${uid()}`, sku: `FG-${uid().toUpperCase()}`, category: 'FINISHED_GOOD', currentStock: 0, unit: 'PC', franchiseId: A.id } });
  const set = (user: any, newQuantity: number) => api('POST', '/api/inventory/adjustment', user, { itemId: item.id, newQuantity, unit: 'PC', note: 'count' });
  const stock = async () => (await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock;
  assert.equal((await set(faA, 10)).status, 403);
  assert.equal(await stock(), 0);
  ok(await set(sa, 10));
  ok(await set(faA, 8));
  assert.equal(await stock(), 8);
  assert.equal((await set(faA, 9)).status, 403);
  assert.equal(await stock(), 8);
});

test('3. an inactive franchise cannot log in or refresh, and can again once active', async () => {
  const email = `${uid()}@t.local`;
  const f = ok(await api('POST', '/api/franchise', sa, { name: `Br ${uid()}`, location: 'Kochi', ownerName: 'O', contactNum: String(9000000000 + Math.floor(Math.random() * 99999999)), gstNumber: KERALA.toLowerCase(), address: '1 MG Road', pincode: '682001', adminUser: { email, password: PASSWORD } }), 201);
  assert.deepEqual([f.gstNumber, f.address, f.pincode], [KERALA, '1 MG Road', '682001']);
  const login = () => call(srv.base, 'POST', '/api/auth/login', undefined as any, { identifier: email, password: PASSWORD });
  ok(await login());
  ok(await api('PATCH', `/api/franchise/${f.id}`, sa, { status: 'INACTIVE' }));
  const refused = await login();
  assert.equal(refused.status, 403);
  assert.match(JSON.stringify(refused.body), /inactive/i);
  ok(await api('PATCH', `/api/franchise/${f.id}`, sa, { status: 'ACTIVE' }));
  ok(await login());
});

test('4. GSTIN rules: format, only the Super Admin sets it, the branch keeps its address', async () => {
  for (const gstNumber of ['123', '99ABCDE1234F1Z5', '32ABCDE1234F1X5']) {
    assert.equal((await api('PATCH', `/api/franchise/${A.id}`, sa, { gstNumber })).status, 400, gstNumber);
  }
  assert.equal((await api('PATCH', `/api/franchise/${A.id}`, sa, { pincode: '12' })).status, 400);
  assert.equal((await api('PATCH', `/api/franchise/${A.id}`, faA, { gstNumber: KERALA })).status, 403);
  ok(await api('PATCH', `/api/franchise/${A.id}`, sa, { gstNumber: KERALA }));
  // The branch form sends the GSTIN back unchanged.
  const own = ok(await api('PATCH', `/api/franchise/${A.id}`, faA, { gstNumber: KERALA, address: '5 Beach Road', pincode: '682002' }));
  assert.deepEqual([own.gstNumber, own.address, own.pincode], [KERALA, '5 Beach Road', '682002']);
  const listed = ok(await api('GET', '/api/franchise', sa)).find((x: any) => x.id === A.id);
  assert.equal(listed.gstNumber, KERALA);
});

test('5. a branch sells under its own GSTIN on bills, tax split and e-way bills', async () => {
  ok(await api('PATCH', '/api/settings/company', sa, { name: 'HQ Foods', gstin: '33AAAAA0000A1Z5', gstNumber: '33ZZZZZ0000Z1Z5', state: 'Tamil Nadu', address: 'HQ Road', city: 'Chennai', pincode: '600001' }));
  const mine = ok(await api('GET', '/api/settings/company', faA));
  assert.deepEqual([mine.name, mine.gstin, mine.state, mine.address], [A.name, KERALA, 'Kerala', '5 Beach Road']);
  // A branch without a GSTIN prints none: never HQ's.
  const bare = ok(await api('GET', '/api/settings/company', faB));
  assert.deepEqual([bare.gstin, bare.state], ['', 'Tamil Nadu']);
  const hq = ok(await api('GET', '/api/settings/company?franchiseId=hq', faA));
  assert.deepEqual([hq.name, hq.gstin], ['HQ Foods', '33AAAAA0000A1Z5']);
  assert.equal(ok(await api('GET', `/api/settings/company?franchiseId=${A.id}`, sa)).gstin, KERALA);
  assert.equal((await api('GET', `/api/settings/company?franchiseId=${A.id}`, faB)).status, 403);

  assert.equal(await resolveSellerState(A.id), 'Kerala');
  assert.equal(await resolveSellerState(B.id), 'Tamil Nadu');
  assert.equal(await resolveSellerState(null), 'Tamil Nadu');

  const product = await prisma.product.create({ data: { name: `Pack ${uid()}`, sku: `FG-${uid().toUpperCase()}`, basePrice: 100, taxPercent: 5, hsnCode: '19059090', productType: 'FINISHED_GOOD', category: 'FINISHED_GOOD' } });
  const bill = (franchiseId: string, stateOfSupply: string) => prisma.order.create({ data: {
    invoiceNum: `INV-${uid()}`, partyType: 'CUSTOMER', customerName: 'Buyer', franchiseId, orderType: 'DINE_IN', status: 'COMPLETED', subTotal: 100, taxAmount: 5, totalAmount: 105, paymentStatus: 'PAID', paymentType: 'CASH', stateOfSupply, inventory_deducted: true,
    orderItems: { create: [{ productId: product.id, quantity: 1, price: 100, taxAmount: 5, unit: 'PC' }] },
    invoice: { create: { status: 'PAID', totalAmount: 105, taxAmount: 5, finalAmount: 105 } as any },
  } as any, include: { invoice: true } }) as any;
  const local = await bill(A.id, 'Kerala');
  const outside = await bill(A.id, 'Tamil Nadu');
  const rows = ok(await api('GET', '/api/reports/gstr1', faA)).sale;
  const split = (b: any) => { const r = rows.find((x: any) => x.invoiceNo === b.invoiceNum); return [r.cgst, r.sgst, r.igst]; };
  assert.deepEqual(split(local), [2.5, 2.5, 0]);
  assert.deepEqual(split(outside), [0, 0, 5]);

  const ewb = ok(await api('GET', `/api/eway-bills/prefill?sourceType=SALE_INVOICE&sourceId=${outside.invoice.id}`, faA));
  assert.deepEqual([ewb.fromGstin, ewb.fromTradeName, ewb.fromAddr1, ewb.fromPincode, ewb.fromStateCode], [KERALA, A.name, '5 Beach Road', '682002', 32]);
  assert.equal(ewb.items[0].igstRate, 5);
  assert.equal(ok(await api('GET', '/api/eway-bills/masters', faA)).consignor.fromGstin, KERALA);
  assert.equal(ok(await api('GET', '/api/eway-bills/masters', sa)).consignor.fromGstin, '33AAAAA0000A1Z5');
});
