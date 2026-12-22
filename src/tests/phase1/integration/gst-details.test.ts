// HSN and GST rate of many items at once: every copy of a SKU changes
// together, a bad row saves nothing, and saved bills keep their tax.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, ensureHq, createFranchise, createUser, tokenFor, startServer, call, uid } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';
import { InventoryService } from '../../../modules/inventory/inventory.service';

requireTestDatabase();
console.log = () => {};

let srv: { base: string; close: () => Promise<void> };
let hq: any, branch: any, admin: any, branchAdmin: any;
before(async () => {
  hq = await ensureHq(); branch = await createFranchise('G');
  admin = await createUser('SUPER_ADMIN', null); branchAdmin = await createUser('FRANCHISE_ADMIN', branch.id);
  srv = await startServer();
});
after(async () => { await srv?.close(); });

const save = (rows: any, user = admin) => call(srv.base, 'PUT', '/api/products/gst-details', tokenFor(user), { rows });
async function pack(mrp?: number) {
  const sku = `FG-${uid().toUpperCase()}-1KG`;
  const product = await prisma.product.create({ data: { name: sku, sku, basePrice: 100, taxPercent: 5, productType: 'FINISHED_GOOD', category: 'FINISHED_GOOD' } });
  const data = { name: sku, sku, category: 'FINISHED_GOOD' as const, currentStock: 0, unit: 'PC', customerPrice: 100, basePrice: 100, gstRate: 5, costPrice: 40, mrp };
  const item = await prisma.inventoryItem.create({ data: { ...data, franchiseId: null } });
  await prisma.inventoryItem.create({ data: { ...data, franchiseId: branch.id } });
  await prisma.$transaction(tx => InventoryService.recordMovement(tx, { itemId: item.id, type: 'PURCHASE_IN', quantity: 50, referenceType: 'TEST_FIXTURE', receiveAtCost: { unitCost: 40, batchNumber: `B-${sku}` } }));
  return { sku, product };
}
const state = async (sku: string) => {
  const items = await prisma.inventoryItem.findMany({ where: { sku } });
  const p = await prisma.product.findUniqueOrThrow({ where: { sku } });
  return [...items.map(i => [i.hsnCode, i.gstRate]), [p.hsnCode, p.taxPercent]];
};

test('HQ, branch and catalog change together; new bills use the rate and old bills keep theirs', async () => {
  const { sku, product } = await pack();
  const bill = async () => {
    const res = await call(srv.base, 'POST', '/api/sales/invoices', tokenFor(admin), { franchiseId: hq.id, partyType: 'CUSTOMER', customerName: 'Buyer', stateOfSupply: 'Tamil Nadu', pendingAllocationConfirmed: true, items: [{ productId: product.id, productName: sku, quantity: 1, unit: 'PC', price: 100 }] });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return prisma.orderItem.findFirstOrThrow({ where: { orderId: res.body.orderId } });
  };
  const old = await bill();
  assert.equal(old.taxAmount, 5);
  const res = await save([{ sku, hsnCode: '0901', gstRate: 18 }]);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.updated, 1);
  assert.deepEqual(await state(sku), [['0901', 18], ['0901', 18], ['0901', 18]]);
  assert.equal((await bill()).taxAmount, 18);
  assert.equal((await prisma.orderItem.findUniqueOrThrow({ where: { id: old.id } })).taxAmount, 5);
  assert.equal(await prisma.auditLog.count({ where: { module: 'GST_DETAILS', recordId: sku } }), 1);
  // Nil-rated goods are billed without tax.
  await save([{ sku, gstRate: 0 }]);
  assert.deepEqual((await state(sku))[0], ['0901', 0]);
  assert.equal((await bill()).taxAmount, 0);
  assert.equal((await save([{ sku, gstRate: 0 }])).body.updated, 0);
});

test('one bad row saves nothing', async () => {
  const a = await pack();
  for (const bad of [{ sku: a.sku, hsnCode: '190' }, { sku: a.sku, gstRate: 7 }, { sku: a.sku, gstRate: null }, { sku: 'NO-SUCH-SKU', gstRate: 5 }]) {
    const b = await pack();
    const res = await save([{ sku: b.sku, hsnCode: '1905', gstRate: 18 }, bad]);
    assert.equal(res.status, 400, JSON.stringify([bad, res.body]));
    assert.deepEqual((await state(b.sku))[0], [null, 5]);
  }
  assert.equal((await save([{ sku: a.sku, gstRate: 5 }, { sku: a.sku, gstRate: 18 }])).status, 400);
  assert.equal((await save([])).status, 400);
});

test('names items whose bill would pass the MRP; only a Super Admin may open or save', async () => {
  const { sku } = await pack(110);
  assert.deepEqual((await save([{ sku, gstRate: 18 }])).body.aboveMrp, [sku]);
  const list = await call(srv.base, 'GET', '/api/products/gst-details', tokenFor(admin));
  assert.equal(list.body.filter((r: any) => r.sku === sku).length, 1);
  assert.equal((await call(srv.base, 'GET', '/api/products/gst-details', tokenFor(branchAdmin))).status, 403);
  assert.equal((await save([{ sku, gstRate: 5 }], branchAdmin)).status, 403);
});
