// Upcountry Franchise and White Label parties: each is billed at its own Set
// Price amount on every document, and never at another party's price.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, ensureHq, createFranchise, createUser, tokenFor, startServer, call, uid } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';
import { InventoryService } from '../../../modules/inventory/inventory.service';

requireTestDatabase();
console.log = () => {};

let srv: { base: string; close: () => Promise<void> };
let hq: any, local: any, upcountry: any, admin: any, upAdmin: any;

before(async () => {
  hq = await ensureHq();
  admin = await createUser('SUPER_ADMIN', null);
  local = await createFranchise('L');
  upcountry = await createFranchise('U');
  upAdmin = await createUser('FRANCHISE_ADMIN', upcountry.id);
  srv = await startServer();
});
after(async () => { await srv?.close(); });

const api = (method: string, path: string, body?: any, user: any = admin) => call(srv.base, method, path, tokenFor(user), body);
const ok = (res: any, status = 200) => { assert.equal(res.status, status, JSON.stringify(res.body)); return res.body; };
const phone = () => `9${Math.floor(1e8 + Math.random() * 9e8)}`;

/** Customer 100 (10% retail discount), Franchise 70, Upcountry 65, White Label 50. */
async function pack(extra: any = {}) {
  const sku = `FG-${uid().toUpperCase()}-1KG`;
  const name = `Pack ${sku}`;
  const product = await prisma.product.create({ data: { name, sku, basePrice: 100, taxPercent: 5, productType: 'FINISHED_GOOD', category: 'FINISHED_GOOD' } });
  const item = await prisma.inventoryItem.create({ data: { name, sku, category: 'FINISHED_GOOD', currentStock: 0, unit: 'PC', customerPrice: 100, dealerPrice: 80, franchisePrice: 70, upcountryFranchisePrice: 65, whiteLabelCost: 50, basePrice: 70, gstRate: 5, hsnCode: '1905', costPrice: 40, discountType: 'PERCENT', discountValue: 10, franchiseId: null, ...extra } });
  await prisma.$transaction(tx => InventoryService.recordMovement(tx, { itemId: item.id, type: 'PURCHASE_IN', quantity: 500, referenceType: 'TEST_FIXTURE', receiveAtCost: { unitCost: 40, batchNumber: `HQ-${sku}` } }));
  return product;
}
const line = (p: any) => ({ productId: p.id, productName: p.name, quantity: 2, unit: 'PC', rate: 1, taxPercent: 5 });
const customer = async (isWhiteLabel: boolean) => ok(await api('POST', '/api/customers', { state: 'Tamil Nadu', name: `C ${uid()}`, phone: phone(), franchiseId: hq.id, isWhiteLabel }), 201);
const invoice = (p: any, party: any) => api('POST', '/api/sales/invoices', { franchiseId: hq.id, pendingAllocationConfirmed: true, stateOfSupply: 'Tamil Nadu', items: [line(p)], ...party });
const invoicePrice = async (body: any) => (await prisma.orderItem.findFirstOrThrow({ where: { orderId: body.orderId } }));

test('only a Super Admin sets the marks, and only where they apply', async () => {
  const denied = await api('PATCH', `/api/franchise/${upcountry.id}`, { isUpcountry: true }, upAdmin);
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
  assert.equal((await prisma.franchise.findUniqueOrThrow({ where: { id: upcountry.id } })).isUpcountry, false);
  ok(await api('PATCH', `/api/franchise/${upcountry.id}`, { isUpcountry: true }));
  assert.equal((await prisma.franchise.findUniqueOrThrow({ where: { id: upcountry.id } })).isUpcountry, true);
  assert.equal((await api('PATCH', `/api/franchise/${hq.id}`, { isUpcountry: true })).status, 400);
  // Saving the form unchanged is still allowed for the branch itself.
  ok(await api('PATCH', `/api/franchise/${upcountry.id}`, { isUpcountry: true, location: 'Salem' }, upAdmin));

  assert.equal((await api('POST', '/api/customers', { name: 'X', phone: phone(), isWhiteLabel: true }, upAdmin)).status, 403);
  assert.equal((await api('POST', '/api/customers', { name: 'X', phone: phone(), franchiseId: local.id, isWhiteLabel: true })).status, 400);
  const c = await customer(false);
  assert.equal(ok(await api('PATCH', `/api/customers/${c.id}`, { isWhiteLabel: true })).isWhiteLabel, true);
});

test('a sale invoice uses the party\'s own price; other parties are unchanged', async () => {
  const p = await pack();
  const cases: Array<[string, any, number, number]> = [];
  const plain = await customer(false), white = await customer(true);
  cases.push(['customer', { partyType: 'CUSTOMER', customerId: plain.id, partyId: plain.id }, 100, 10]);
  cases.push(['white label', { partyType: 'CUSTOMER', customerId: white.id, partyId: white.id }, 50, 0]);
  cases.push(['franchise', { partyType: 'FRANCHISE', partyId: local.id }, 70, 0]);
  cases.push(['upcountry', { partyType: 'FRANCHISE', partyId: upcountry.id }, 65, 0]);
  for (const [name, party, price, discount] of cases) {
    const item = await invoicePrice(ok(await invoice(p, party), 201));
    assert.equal(item.price, price, name);
    assert.equal(item.discountPct, discount, `${name} discount`);
  }
});

test('estimate, proforma, sales order and delivery challan use the same price', async () => {
  const p = await pack();
  const white = await customer(true);
  for (const [party, price] of [[{ partyType: 'CUSTOMER', customerId: white.id, partyId: white.id }, 50], [{ partyType: 'FRANCHISE', partyId: upcountry.id }, 65]] as Array<[any, number]>) {
    for (const path of ['/api/sales/quotations', '/api/sales/proforma-invoices', '/api/sales/orders']) {
      const doc = ok(await api('POST', path, { ...party, customerName: 'P', items: [line(p)] }), 201);
      assert.equal(doc.items[0].rate, price, `${path} ${party.partyType}`);
      assert.equal(doc.discountAmount, 0, `${path} discount`);
    }
    const to = party.partyType === 'FRANCHISE' ? { franchiseId: upcountry.id } : { customerId: white.id };
    assert.equal(ok(await api('POST', '/api/sales/delivery-challans', { ...to, status: 'DRAFT', items: [line(p)] }), 201).items[0].rate, price);
  }
});

test('POS bills a White Label customer at that price', async () => {
  const p = await pack();
  const white = await customer(true);
  const res = await api('POST', '/api/pos/checkout', { franchiseId: hq.id, partyType: 'CUSTOMER', customerId: white.id, customerName: white.name, paymentMode: 'CASH', creditSale: true, paidAmount: 0, items: [{ productId: p.id, quantity: 2, price: 1, unit: 'PC' }] });
  assert.ok(res.status < 300, JSON.stringify(res.body));
  const item = await prisma.orderItem.findFirstOrThrow({ where: { productId: p.id } });
  assert.equal(item.price, 50);
});

test('an upcountry branch sees and orders at its own price', async () => {
  const p = await pack();
  const seen = ok(await api('GET', '/api/products?stockSource=HQ&includeAll=true', undefined, upAdmin)).find((x: any) => x.id === p.id);
  assert.equal(seen.sellingPrices.FRANCHISE, 65);
  assert.equal('WHITE_LABEL' in seen.sellingPrices, false, 'HQ\'s White Label amount stays with HQ');
  const order = ok(await api('POST', '/api/franchise-orders', { franchiseId: upcountry.id, items: [{ productId: p.id, quantity: 2 }] }, upAdmin), 201);
  const saved = await prisma.franchiseOrderItem.findFirstOrThrow({ where: { productId: p.id } });
  assert.equal(saved.unitPrice, 65, JSON.stringify(order));
});

test('a missing price stops the bill instead of using another one', async () => {
  const p = await pack({ upcountryFranchisePrice: null, whiteLabelCost: null });
  const white = await customer(true);
  for (const [party, label] of [[{ partyType: 'CUSTOMER', customerId: white.id, partyId: white.id }, /no White Label Cost/], [{ partyType: 'FRANCHISE', partyId: upcountry.id }, /no Upcountry Franchise price/]] as Array<[any, RegExp]>) {
    const res = await invoice(p, party);
    assert.ok(res.status >= 400, JSON.stringify(res.body));
    assert.match(JSON.stringify(res.body), label);
    assert.match(JSON.stringify((await api('POST', '/api/sales/orders', { ...party, items: [line(p)] })).body), label);
  }
  assert.equal(await prisma.orderItem.count({ where: { productId: p.id } }), 0);
});
