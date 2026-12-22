// Place of supply decides CGST + SGST or IGST. It comes from the document,
// else the buyer's GSTIN, else the buyer's state; never from a city.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, ensureHq, createFranchise, createUser, tokenFor, startServer, call, uid } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';
import { InventoryService } from '../../../modules/inventory/inventory.service';
import { canonicalState, isInterState, resolveSellerState, splitGstAmount } from '../../../utils/gst-tax.util';

requireTestDatabase();
console.log = () => {};

let srv: { base: string; close: () => Promise<void> };
let hq: any, admin: any, product: any;

before(async () => {
  hq = await ensureHq();
  admin = await createUser('SUPER_ADMIN', null);
  const sku = `FG-${uid().toUpperCase()}-1KG`;
  product = await prisma.product.create({ data: { name: sku, sku, basePrice: 100, taxPercent: 5, productType: 'FINISHED_GOOD', category: 'FINISHED_GOOD' } });
  const item = await prisma.inventoryItem.create({ data: { name: sku, sku, category: 'FINISHED_GOOD', currentStock: 0, unit: 'PC', customerPrice: 100, dealerPrice: 80, franchisePrice: 70, basePrice: 70, gstRate: 5, costPrice: 40, franchiseId: null } });
  await prisma.$transaction(tx => InventoryService.recordMovement(tx, { itemId: item.id, type: 'PURCHASE_IN', quantity: 500, referenceType: 'TEST_FIXTURE', receiveAtCost: { unitCost: 40, batchNumber: `HQ-${sku}` } }));
  srv = await startServer();
});
after(async () => { await srv?.close(); });

const api = (method: string, path: string, body?: any) => call(srv.base, method, path, tokenFor(admin), body);
const ok = (res: any, status = 200) => { assert.equal(res.status, status, JSON.stringify(res.body)); return res.body; };
const gstin = (state: string) => `${state}${Array.from({ length: 5 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join('')}${1000 + Math.floor(Math.random() * 9000)}A1Z5`;
const customer = (extra: any = {}) => prisma.customer.create({ data: { name: `C ${uid()}`, phone: `9${Math.floor(1e8 + Math.random() * 9e8)}`, franchiseId: hq.id, ...extra } });
const line = () => ({ productId: product.id, productName: product.name, quantity: 2, unit: 'PC', rate: 1, taxPercent: 5 });
const invoice = (party: any) => api('POST', '/api/sales/invoices', { franchiseId: hq.id, pendingAllocationConfirmed: true, items: [line()], ...party });
const saved = async (body: any) => (await prisma.order.findUniqueOrThrow({ where: { id: body.orderId } })).stateOfSupply;
const forCustomer = (c: any, extra: any = {}) => ({ partyType: 'CUSTOMER', customerId: c.id, partyId: c.id, ...extra });

test('state names are recognised in any spelling; cities are not states', () => {
  assert.equal(canonicalState('33 - tamil nadu'), 'Tamil Nadu');
  assert.equal(canonicalState('Tamilnadu'), 'Tamil Nadu');
  assert.equal(canonicalState('Jammu & Kashmir'), 'Jammu and Kashmir');
  assert.equal(canonicalState('32'), 'Kerala');
  assert.equal(canonicalState('Pondicherry'), 'Puducherry');
  assert.equal(canonicalState('Chennai'), null);
  assert.equal(isInterState('Jammu & Kashmir', 'Jammu and Kashmir'), false);
});

test('the four examples: same state is CGST + SGST, another state is IGST', () => {
  for (const [seller, place, igst] of [['Tamil Nadu', 'Tamil Nadu', false], ['Tamil Nadu', 'Kerala', true], ['Karnataka', 'Tamil Nadu', true], ['Kerala', 'Kerala', false]] as const) {
    const s = splitGstAmount(10.01, place, seller);
    assert.deepEqual([s.igst > 0, s.cgst + s.sgst > 0], [igst, !igst], `${seller} to ${place}`);
    assert.equal(Number((s.cgst + s.sgst + s.igst).toFixed(2)), 10.01);
  }
});

test('an invoice takes the chosen state, then the GSTIN, then the saved state', async () => {
  const c = await customer({ gstNumber: gstin('32'), state: 'Karnataka' });
  assert.equal(await saved(ok(await invoice(forCustomer(c, { stateOfSupply: 'Tamil Nadu' })), 201)), 'Tamil Nadu');
  assert.equal(await saved(ok(await invoice(forCustomer(c)), 201)), 'Kerala');
  assert.equal(await saved(ok(await invoice(forCustomer(await customer({ state: 'Karnataka' }))), 201)), 'Karnataka');
});

test('a branch bill uses the branch GSTIN, not its city', async () => {
  const branch = await createFranchise('P');
  await prisma.franchise.update({ where: { id: branch.id }, data: { gstNumber: gstin('33'), location: 'Chennai' } });
  assert.equal(await saved(ok(await invoice({ partyType: 'FRANCHISE', partyId: branch.id, stateOfSupply: 'Chennai' }), 201)), 'Tamil Nadu');
});

test('an invoice without any known state is refused, and nothing is saved', async () => {
  const c = await customer();
  const before = await prisma.order.count();
  const res = await invoice(forCustomer(c));
  assert.equal(res.status, 400, JSON.stringify(res.body));
  assert.match(JSON.stringify(res.body), /Place of Supply/);
  assert.equal(await prisma.order.count(), before);
  ok(await invoice(forCustomer(c, { stateOfSupply: 'Kerala' })), 201);
});

test('estimate, sales order and challan save the same place', async () => {
  const c = await customer({ gstNumber: gstin('29') });
  const party = forCustomer(c, { stateOfSupply: 'Bengaluru' });
  const quote = ok(await api('POST', '/api/sales/quotations', { ...party, items: [line()] }), 201);
  assert.equal(quote.stateOfSupply, 'Karnataka');
  const order = ok(await api('POST', '/api/sales/orders', { ...party, items: [line()] }), 201);
  assert.equal(order.stateOfSupply, 'Karnataka');
  assert.equal(ok(await api('PATCH', `/api/sales/orders/${order.id}`, { stateOfSupply: 'Kerala' })).stateOfSupply, 'Kerala');
  const challan = ok(await api('POST', '/api/sales/delivery-challans', { customerId: c.id, stateOfSupply: '', items: [line()] }), 201);
  assert.equal(challan.stateOfSupply, 'Karnataka');
  assert.equal(ok(await api('PATCH', `/api/sales/delivery-challans/${challan.id}`, { stateOfSupply: 'Kochi' })).stateOfSupply, 'Karnataka');
});

test('a counter sale is supplied in the seller state', async () => {
  const c = await customer({ gstNumber: gstin('32') });
  const res = await api('POST', '/api/pos/checkout', { franchiseId: hq.id, partyType: 'CUSTOMER', customerId: c.id, partyId: c.id, creditSale: true, paidAmount: 0, paymentMode: 'CASH', items: [{ productId: product.id, quantity: 1, price: 100 }], subTotal: 100, taxAmount: 5, discountAmount: 0, totalAmount: 105 });
  assert.ok(res.status < 300, JSON.stringify(res.body));
  const order = await prisma.order.findFirstOrThrow({ where: { customerId: c.id } });
  assert.equal(order.stateOfSupply, await resolveSellerState(hq.id));
});
