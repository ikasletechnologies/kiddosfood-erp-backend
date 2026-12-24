import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../../../lib/prisma';
import { WarehouseService } from '../../../modules/warehouse/warehouse.service';
import { requireTestDatabase, createFranchise, createStockedItem, ensureHq, uid } from '../helpers/fixtures';

requireTestDatabase();

// Stock moved without a warehouse belongs to the main warehouse of the item's owner.
const make = (name: string) => { const n = `${name} ${uid()}`; return prisma.warehouse.create({ data: { name: n, nameKey: n.toLowerCase().replace(/[^a-z0-9]/g, '') } }); };
let hqId: string, oldPrimary: string | null, central: { id: string }, store: { id: string }, branchId: string;
before(async () => {
  const hq = await ensureHq();
  hqId = hq.id; oldPrimary = hq.primaryWarehouseId;
  central = await make('Central'); store = await make('Store');
  await prisma.franchise.update({ where: { id: hqId }, data: { primaryWarehouseId: central.id } });
  branchId = (await createFranchise('WH')).id;
  await prisma.franchise.update({ where: { id: branchId }, data: { primaryWarehouseId: store.id } });
});
after(async () => { await prisma.franchise.update({ where: { id: hqId }, data: { primaryWarehouseId: oldPrimary } }); });

const qty = async (warehouseId: string, itemId: string) => ((await WarehouseService.getWarehouseStock(warehouseId)) as any[]).filter(r => r.itemId === itemId).reduce((n, r) => n + r.balance, 0);

test('shows HQ stock in the central warehouse and branch stock only in its own', async () => {
  const shared = await createStockedItem({ franchiseId: null, qty: 10 });
  const own = await createStockedItem({ franchiseId: hqId, qty: 4 });
  const branch = await createStockedItem({ franchiseId: branchId, qty: 7 });
  assert.deepEqual([await qty(central.id, shared.id), await qty(central.id, own.id), await qty(central.id, branch.id)], [10, 4, 0]);
  assert.deepEqual([await qty(store.id, shared.id), await qty(store.id, own.id), await qty(store.id, branch.id)], [0, 0, 7]);
});

test('takes away a sale that names no warehouse, and lets the rest go into a bin', async () => {
  const item = await createStockedItem({ franchiseId: null, qty: 0 });
  await prisma.stockMovement.create({ data: { itemId: item.id, movementType: 'PURCHASE_IN', quantity: 10, baseQty: 10, warehouseId: central.id } });
  await prisma.stockMovement.create({ data: { itemId: item.id, movementType: 'SALES_OUT', quantity: -3, baseQty: -3 } });
  assert.deepEqual(await qty(central.id, item.id), 7);
  const bin = await prisma.warehouseBin.create({ data: { warehouseId: central.id, code: `B-${uid()}` } });
  await assert.rejects(WarehouseService.assignBin({ warehouseId: central.id, itemId: item.id, quantity: 8, newBinId: bin.id }), /Only 7 is not yet in a bin/);
  await WarehouseService.assignBin({ warehouseId: central.id, itemId: item.id, quantity: 7, newBinId: bin.id });
  const rows = ((await WarehouseService.getWarehouseStock(central.id)) as any[]).filter(r => r.itemId === item.id);
  assert.deepEqual(rows.map(r => [r.binId, r.balance]), [[bin.id, 7]]);
});
