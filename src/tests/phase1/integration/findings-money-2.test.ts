// Second group of fixes from the findings list: books, vendor ledger, sale cost, discounts, lot rules.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, ensureHq, createFranchise, createUser, tokenFor, startServer, call, uid } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';
import { FinanceService } from '../../../modules/finance/finance.service';
import { InventoryService } from '../../../modules/inventory/inventory.service';
import { postVendorLedger } from '../../../modules/procurement/vendor-settlement';
import { ProductionCostingService } from '../../../modules/production/production-costing.service';
import { ProductionService } from '../../../modules/production/production.service';

requireTestDatabase();
console.log = () => {};

let srv: { base: string; close: () => Promise<void> };
let hq: any, A: any, faA: any, customer: any;

before(async () => {
  hq = await ensureHq();
  A = await createFranchise('M2');
  faA = await createUser('FRANCHISE_ADMIN', A.id);
  customer = await prisma.customer.create({ data: { name: `Cust ${uid()}`, state: 'Tamil Nadu', phone: `9${Math.floor(1e8 + Math.random() * 9e8)}`, franchiseId: A.id } });
  srv = await startServer();
});
after(async () => { await srv?.close(); });

const near = (a: any, b: number, what = '') => assert.ok(Math.abs(Number(a) - b) < 0.011, `${what} expected ${b}, got ${a}`);
const vendor = (franchiseId: string | null) => prisma.vendor.create({ data: { name: `Vendor ${uid()}`, contact: '9000000000', franchiseId } });
const entry = (vendorId: string, type: 'CREDIT' | 'DEBIT', amount: number, extra: any = {}) =>
  prisma.$transaction(tx => postVendorLedger(tx, { vendorId, type, amount, referenceType: type === 'CREDIT' ? 'PURCHASE' : 'PAYMENT', ...extra }));
const creditors = async (franchiseId: string) => {
  const r: any = await FinanceService.getTrialBalanceReport({ franchiseId });
  const row = JSON.stringify(r).includes('Sundry Creditors') ? findRow(r, 'Sundry Creditors') : null;
  assert.ok(row, 'Sundry Creditors row');
  return row.credit - row.debit;
};
function findRow(node: any, name: string): any {
  if (!node || typeof node !== 'object') return null;
  if (typeof node.name === 'string' && node.name.trim() === name) return node;
  for (const v of Object.values(node)) { const hit = findRow(v, name); if (hit) return hit; }
  return null;
}
const advances = async (franchiseId: string) => Number(findRow(await FinanceService.getBalanceSheetReport({ franchiseId }), '• Advances to Vendors')?.amount || 0);

test('LOG-14: a branch\'s Sundry Creditors is its vendors\' ledger; an advance is an asset', async () => {
  const F = await createFranchise('Books');
  const v = await vendor(F.id);
  await entry(v.id, 'CREDIT', 500, { referenceType: 'OPENING_BALANCE' });
  await entry(v.id, 'CREDIT', 1000);
  await entry(v.id, 'DEBIT', 300);
  await entry(v.id, 'DEBIT', 200, { referenceType: 'RETURN' });
  near(await creditors(F.id), 1000, 'creditors');
  near(await advances(F.id), 0, 'advances');
  await entry((await vendor(F.id)).id, 'DEBIT', 250);
  near(await advances(F.id), 250, 'advances');
});

test('LOG-14: HQ\'s books include HQ records saved without a branch', async () => {
  const before = await creditors(hq.id);
  await entry((await vendor(null)).id, 'CREDIT', 700);
  await entry((await vendor(hq.id)).id, 'CREDIT', 40);
  await entry((await vendor(A.id)).id, 'CREDIT', 9000);
  near(await creditors(hq.id) - before, 740, 'HQ change');
});

test('LOG-16: a backdated vendor entry corrects the balances after it', async () => {
  const v = await vendor(A.id);
  const day = (n: number) => new Date(Date.UTC(2026, 0, n));
  await entry(v.id, 'CREDIT', 100, { createdAt: day(1) });
  await entry(v.id, 'CREDIT', 50, { createdAt: day(10) });
  const back = await entry(v.id, 'DEBIT', 30, { createdAt: day(5) });
  near(back.balanceAfterTransaction, 70, 'returned row');
  const rows = await prisma.vendorLedger.findMany({ where: { vendorId: v.id }, orderBy: { createdAt: 'asc' } });
  assert.deepEqual(rows.map(r => r.balanceAfterTransaction), [100, 70, 120]);
});

async function saleItem(unitCost = 40) {
  const sku = `FG-${uid().toUpperCase()}`;
  const product = await prisma.product.create({ data: { name: `Pack ${sku}`, sku, basePrice: 100, taxPercent: 5, productType: 'FINISHED_GOOD', category: 'FINISHED_GOOD' } });
  const item = await prisma.inventoryItem.create({ data: { name: product.name, sku, category: 'FINISHED_GOOD', currentStock: 0, unit: 'PC', customerPrice: 100, gstRate: 5, costPrice: unitCost, franchiseId: A.id } });
  await receive(item.id, 10, { unitCost });
  return { product, item };
}
const receive = (itemId: string, qty: number, lot: any = {}) => prisma.$transaction(tx => InventoryService.recordMovement(tx, {
  itemId, type: 'PURCHASE_IN', quantity: qty, referenceType: 'TEST_FIXTURE', receiveAtCost: { unitCost: 10, batchNumber: `B-${uid()}`, ...lot },
}));
// '/api/finance/invoices' takes the goods out at once; '/api/sales/invoices' waits for the dispatch.
const invoice = (line: any, path = '/api/sales/invoices') => call(srv.base, 'POST', path, tokenFor(faA), {
  franchiseId: A.id, partyType: 'CUSTOMER', customerId: customer.id, partyId: customer.id,
  items: [{ productName: 'Line', quantity: 2, unit: 'PC', rate: 100, price: 100, taxPercent: 5, ...line }],
});

test('LOG-04: the cost of a sale is saved on the invoice line and stays', async () => {
  const { item, product } = await saleItem(40);
  // sent as the stock item's id; must be kept as the product's id
  const res = await invoice({ productId: item.id }, '/api/finance/invoices');
  assert.equal(res.status, 201, JSON.stringify(res.body));
  await prisma.inventoryItem.update({ where: { id: item.id }, data: { costPrice: 999 } });
  const [line] = await prisma.orderItem.findMany({ where: { orderId: res.body.orderId } });
  assert.equal(line.productId, product.id);
  near(line.totalCost, 80, 'total cost');
  near(line.unitCost, 40, 'unit cost');
});

test('LOG-04: an invoice line without a product is refused with a clear message', async () => {
  const orders = await prisma.order.count({ where: { franchiseId: A.id } });
  const res = await invoice({ productName: 'Free text' });
  assert.equal(res.status, 400, JSON.stringify(res.body));
  assert.match(String(res.body.error), /Select a product for "Free text"/);
  assert.equal(await prisma.order.count({ where: { franchiseId: A.id } }), orders);
});

test('LOG-42: a discount % works on the server\'s price, not the price sent', async () => {
  const { product } = await saleItem();
  const res = await invoice({ productId: product.id, rate: 105, price: 105, discountPct: 10 });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const [line] = await prisma.orderItem.findMany({ where: { orderId: res.body.orderId } });
  near(line.discountPct, 10, 'discount %');
  near(line.taxAmount, 9, 'tax on 180');
  near(line.totalAmount, 189, 'line total');
});

test('LOG-35: the packaging cost preview uses only this batch\'s own lots', async () => {
  const sku = `BULK-${uid().toUpperCase()}`;
  const product = await prisma.product.create({ data: { name: `Bulk ${sku}`, sku, basePrice: 100, productType: 'FINISHED_GOOD', category: 'FINISHED_GOOD' } });
  const bulk = await prisma.inventoryItem.create({ data: { name: product.name, sku, category: 'FINISHED_GOOD', currentStock: 0, unit: 'KG', franchiseId: A.id } });
  const batches: any[] = [];
  for (const unitCost of [100, 160]) {
    const b = await prisma.productBatch.create({ data: { productId: product.id, quantity: 10, franchiseId: A.id, qcStatus: 'APPROVED', unitCost, totalCost: unitCost * 10 } });
    await receive(bulk.id, 10, { unitCost, productBatchId: b.id });
    batches.push(b);
  }
  const cost = async (id: string) => (await ProductionCostingService.previewPackagingCost(id, { rows: [{ packetSize: '500g', packedQty: 4 }], expenses: [] },
    (s, u) => ProductionService.parseWeight(s, u), (tx, b, f) => ProductionService.resolveBulkItem(tx, b, f))).rows[0].rawMaterialPerPacket;
  near(await cost(batches[0].id), 50, 'first batch');
  near(await cost(batches[1].id), 80, 'second batch');
});

const stockItem = (currentStock = 0) => prisma.inventoryItem.create({ data: { name: `Lot item ${uid()}`, sku: `LI-${uid()}`, category: 'FINISHED_GOOD', unit: 'PC', currentStock, costPrice: 10, franchiseId: A.id } });
const out = (itemId: string, qty: number, type = 'SALES_OUT') => prisma.$transaction(tx => InventoryService.recordMovement(tx, { itemId, type, quantity: -qty, referenceType: 'TEST' } as any));
const stock = async (id: string) => (await prisma.inventoryItem.findUniqueOrThrow({ where: { id } })).currentStock;

test('LOG-03: expired stock cannot be sold, but can be written off', async () => {
  const i = await stockItem();
  await receive(i.id, 5, { expDate: new Date('2020-01-01T00:00:00.000Z') });
  await assert.rejects(out(i.id, 2), /expired/);
  assert.equal(await stock(i.id), 5);
  await out(i.id, 2, 'WASTE_OUT');
  assert.equal(await stock(i.id), 3);
});

test('LOG-02: stock reserved for an order is not sold to someone else', async () => {
  const i = await stockItem();
  await receive(i.id, 5);
  const lot = await prisma.inventoryBatch.findFirstOrThrow({ where: { inventoryItemId: i.id } });
  const order = await prisma.franchiseOrder.create({ data: { orderNumber: `FO-${uid()}`, franchiseId: A.id, totalAmount: 0 } });
  await prisma.inventoryReservation.create({ data: { franchiseOrderId: order.id, allocations: { create: [{ inventoryBatchId: lot.id, inventoryItemId: i.id, reservedQty: 4 }] } } });
  await assert.rejects(out(i.id, 2), /reserved/);
  await out(i.id, 1);
  assert.equal((await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: lot.id } })).currentQty, 4);
});

test('LOG-02/03: old stock that was never kept in lots still sells', async () => {
  const i = await stockItem(6);
  await out(i.id, 4);
  assert.equal(await stock(i.id), 2);
});
