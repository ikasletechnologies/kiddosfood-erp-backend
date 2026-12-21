import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../../../lib/prisma';
import { InventoryService } from '../../../modules/inventory/inventory.service';
import { requireTestDatabase, ensureHq, createFranchise, uid } from '../helpers/fixtures';

requireTestDatabase();
console.log = () => {};

let hq: any;
before(async () => { hq = await ensureHq(); });

test('HQ cannot add the same material twice, whether it is sent as the HQ id or as null', async () => {
  const name = `Urad dal ${uid()}`;
  await InventoryService.createItem({ name, unit: 'kg', category: 'RAW_MATERIAL', franchiseId: hq.id });
  for (const franchiseId of [hq.id, null]) {
    await assert.rejects(InventoryService.createItem({ name: name.toUpperCase(), unit: 'kg', category: 'RAW_MATERIAL', franchiseId }), /already exists/);
  }
  assert.equal(await prisma.inventoryItem.count({ where: { name: { equals: name, mode: 'insensitive' } } }), 1);
});

test('a branch may hold a material HQ also has, but only once', async () => {
  const name = `Methi ${uid()}`;
  const branch = await createFranchise();
  await InventoryService.createItem({ name, unit: 'kg', category: 'RAW_MATERIAL', franchiseId: hq.id });
  await InventoryService.createItem({ name, unit: 'kg', category: 'RAW_MATERIAL', franchiseId: branch.id });
  await assert.rejects(InventoryService.createItem({ name, unit: 'kg', category: 'RAW_MATERIAL', franchiseId: branch.id }), /already exists/);
});

test('HQ finished goods may share a name across pack sizes', async () => {
  const name = `Idli podi ${uid()}`;
  for (const size of ['100G', '250G']) await InventoryService.createItem({ name, sku: `FG-${uid()}-${size}`, category: 'FINISHED_GOOD', franchiseId: hq.id });
  assert.equal(await prisma.inventoryItem.count({ where: { name } }), 2);
});
