import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../../../lib/prisma';
import { InventoryService } from '../../../modules/inventory/inventory.service';
import { LogisticsService } from '../../../modules/logistics/logistics.service';
import { SalesService } from '../../../modules/sales/sales.service';
import { WarehouseService } from '../../../modules/warehouse/warehouse.service';
import { requireTestDatabase, ensureHq, createFranchise, createUser, uid } from '../helpers/fixtures';

requireTestDatabase();
console.log = () => {};

let hq: any, branch: any, otherBranch: any, admin: any, centralWarehouse: any;

before(async () => {
  hq = await ensureHq();
  branch = await createFranchise('Stock branch');
  otherBranch = await createFranchise('Stock destination');
  admin = await createUser('SUPER_ADMIN', null);
  centralWarehouse = hq.primaryWarehouseId
    ? await prisma.warehouse.findUniqueOrThrow({ where: { id: hq.primaryWarehouseId } })
    : await prisma.warehouse.create({ data: { name: `Central ${uid()}`, nameKey: `central${uid()}`, code: `CW-${uid()}` } });
  if (!hq.primaryWarehouseId) {
    hq = await prisma.franchise.update({ where: { id: hq.id }, data: { primaryWarehouseId: centralWarehouse.id } });
  }
});

async function stocked(franchiseId: string | null, sku = `SKU-${uid()}`, quantity = 10) {
  const item = await prisma.inventoryItem.create({ data: { name: `Stock ${uid()}`, sku, category: 'FINISHED_GOOD', unit: 'PC', currentStock: 0, costPrice: 17, franchiseId } });
  const expiry = new Date('2035-06-30T00:00:00.000Z');
  await prisma.$transaction(tx => InventoryService.recordMovement(tx, { itemId: item.id, type: 'PURCHASE_IN', quantity, referenceType: 'TEST_FIXTURE', receiveAtCost: { unitCost: 17, batchNumber: `B-${uid()}`, lotNumber: `LOT-${uid()}`, mfgDate: new Date('2030-01-01T00:00:00.000Z'), expDate: expiry } }));
  return { item, lot: await prisma.inventoryBatch.findFirstOrThrow({ where: { inventoryItemId: item.id } }), expiry };
}

test('LOG-11: transfer receipt preserves lot, expiry, and cost', async () => {
  const source = await stocked(branch.id);
  const transfer = await prisma.stockTransfer.create({ data: { fromBranchId: branch.id, toBranchId: otherBranch.id, items: { create: [{ inventoryItemId: source.item.id, quantity: 2 }, { inventoryItemId: source.item.id, quantity: 3 }] } } });
  const actor: any = { userId: admin.id, role: 'SUPER_ADMIN' };
  await LogisticsService.dispatchTransfer(transfer.id, actor);
  await LogisticsService.completeTransfer(transfer.id, actor);
  const destination = await prisma.inventoryItem.findFirstOrThrow({ where: { franchiseId: otherBranch.id, sku: source.item.sku } });
  const lots = await prisma.inventoryBatch.findMany({ where: { inventoryItemId: destination.id } });
  assert.equal(lots.length, 1);
  assert.deepEqual([lots[0].lotNumber, lots[0].expDate?.toISOString(), lots[0].unitCost, lots[0].currentQty], [source.lot.lotNumber, source.expiry.toISOString(), 17, 5]);
});

test('LOG-10: challan receipt at a branch preserves lot, expiry, and cost', async () => {
  const source = await stocked(null);
  const product = await prisma.product.create({ data: { name: source.item.name, sku: source.item.sku, basePrice: 30 } });
  const challan = await prisma.deliveryChallan.create({ data: { challanNumber: `DC-${uid()}`, sourceFranchiseId: hq.id, franchiseId: branch.id, status: 'IN_TRANSIT', items: { create: [{ productId: product.id, productName: product.name, quantity: 4, unit: 'PC', inventoryBatchId: source.lot.id }] } }, include: { items: true } });
  await prisma.$transaction(async tx => {
    await (SalesService as any).dispatchChallanStock(challan, admin.id, tx);
    await (SalesService as any).receiveChallanStock(challan, admin.id, tx);
  });
  const destination = await prisma.inventoryItem.findFirstOrThrow({ where: { franchiseId: branch.id, sku: source.item.sku } });
  const lot = await prisma.inventoryBatch.findFirstOrThrow({ where: { inventoryItemId: destination.id } });
  assert.deepEqual([lot.lotNumber, lot.expDate?.toISOString(), lot.unitCost, lot.currentQty], [source.lot.lotNumber, source.expiry.toISOString(), 17, 4]);
});

test('LOG-10: cancelling a dispatched challan restores its original lot once', async () => {
  const source = await stocked(null);
  const product = await prisma.product.create({ data: { name: source.item.name, sku: source.item.sku, basePrice: 30 } });
  const challan = await prisma.deliveryChallan.create({ data: { challanNumber: `DC-${uid()}`, sourceFranchiseId: hq.id, status: 'IN_TRANSIT', items: { create: [{ productId: product.id, productName: product.name, quantity: 4, unit: 'PC', inventoryBatchId: source.lot.id }] } }, include: { items: true } });
  await prisma.$transaction(tx => (SalesService as any).dispatchChallanStock(challan, admin.id, tx));
  await SalesService.updateDeliveryChallan(challan.id, { status: 'CANCELLED' }, admin.id);
  await SalesService.updateDeliveryChallan(challan.id, { status: 'CANCELLED' }, admin.id);
  const lot = await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: source.lot.id } });
  const restores = await prisma.stockMovement.findMany({ where: { itemId: source.item.id, referenceType: 'DELIVERY_CHALLAN', referenceId: challan.id, quantity: { gt: 0 } } });
  assert.equal(lot.currentQty, 10);
  assert.equal(restores.length, 1);
  assert.equal(restores[0].batchId, source.lot.id);
});

test('LOG-22: two parallel central moves cannot overdraw one bin', async () => {
  const item = await prisma.inventoryItem.create({ data: { name: `Central ${uid()}`, sku: `CW-${uid()}`, category: 'RAW_MATERIAL', unit: 'PC', currentStock: 0, franchiseId: null } });
  const [from, toA, toB] = await Promise.all(['FROM', 'TOA', 'TOB'].map(code => prisma.warehouseBin.create({ data: { warehouseId: centralWarehouse.id, code: `${code}-${uid()}`, capacity: 20 } })));
  const received = await WarehouseService.centralStockIn({ itemId: item.id, binId: from.id, quantity: 5 });
  const results = await Promise.allSettled([
    WarehouseService.moveCentralStock({ itemId: item.id, batchId: received.batchId, fromBinId: from.id, toBinId: toA.id, quantity: 4 }),
    WarehouseService.moveCentralStock({ itemId: item.id, batchId: received.batchId, fromBinId: from.id, toBinId: toB.id, quantity: 4 }),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
});

test('LOG-22: assignBin refuses a destination over capacity', async () => {
  const item = await prisma.inventoryItem.create({ data: { name: `Unbinned ${uid()}`, sku: `UB-${uid()}`, category: 'RAW_MATERIAL', unit: 'PC', currentStock: 4, franchiseId: null } });
  const bin = await prisma.warehouseBin.create({ data: { warehouseId: centralWarehouse.id, code: `CAP-${uid()}`, capacity: 3 } });
  await prisma.stockMovement.create({ data: { itemId: item.id, movementType: 'ADJUSTMENT', quantity: 4, baseQty: 4, warehouseId: centralWarehouse.id } });
  await assert.rejects(WarehouseService.assignBin({ warehouseId: centralWarehouse.id, itemId: item.id, quantity: 4, newBinId: bin.id }), /capacity exceeded/);
});
