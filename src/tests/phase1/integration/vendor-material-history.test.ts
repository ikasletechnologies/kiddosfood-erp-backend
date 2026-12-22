// Vendor Material History names the PO and GRN behind every material.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, ensureHq, createUser, createStockedItem, tokenFor, startServer, call, uid } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';

requireTestDatabase();
let srv: { base: string; close: () => Promise<void> };
before(async () => { srv = await startServer(); });
after(async () => { await srv.close(); await prisma.$disconnect(); });

test('each completed GRN is listed once with its PO, newest first; the totals stay combined', async () => {
  const hq = await ensureHq();
  const admin = await createUser('SUPER_ADMIN', null);
  const made: any = await createStockedItem({ franchiseId: hq.id, qty: 1, category: 'RAW_MATERIAL' });
  const item = made.item || made;
  const vendor = await prisma.vendor.create({ data: { name: `Vendor ${uid()}`, contact: '9000000000' } as any });
  const mark = uid();
  const po = (n: number) => prisma.procurementOrder.create({ data: { vendorId: vendor.id, franchiseId: hq.id, totalAmount: 100, poNumber: `PO-${mark}-${n}`, poItems: { create: [{ inventoryItemId: item.id, quantity: 50, price: 10, unit: item.unit, gstRate: 0 }] } } as any });
  const grn = (poId: string, n: number, day: number, lines: number[], status = 'COMPLETED') => prisma.goodsReceipt.create({ data: {
    poId, vendorId: vendor.id, grnNumber: `GRN-${mark}-${n}`, status, receivedAt: new Date(Date.UTC(2026, 10, day)),
    items: { create: lines.map(q => ({ materialId: item.id, quantity: q || 5, receivedQty: q || 5, acceptedQty: q, rejectedQty: q ? 0 : 5, price: 10, unit: item.unit })) },
  } as any });
  const first = await po(1), second = await po(2);
  await grn(first.id, 1, 1, [10]);
  await grn(first.id, 2, 9, [5, 5]);          // two lots in one delivery
  await grn(second.id, 3, 5, [20]);
  await grn(second.id, 4, 12, [7], 'PENDING'); // not received yet
  await grn(second.id, 5, 13, [0]);            // everything rejected

  const res = await call(srv.base, 'GET', `/api/vendors/${vendor.id}`, tokenFor(admin));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const [row, ...rest] = res.body.suppliedMaterials;
  assert.equal(rest.length, 0);
  assert.deepEqual([row.totalQuantity, row.totalAmount], [40, 400]);
  assert.deepEqual(row.supplies.map((s: any) => [s.poNumber, s.grnNumber]), [
    [`PO-${mark}-1`, `GRN-${mark}-2`], [`PO-${mark}-2`, `GRN-${mark}-3`], [`PO-${mark}-1`, `GRN-${mark}-1`],
  ]);
});
