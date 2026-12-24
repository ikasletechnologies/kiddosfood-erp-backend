import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  requireTestDatabase,
  ensureHq,
  createFranchise,
  createUser,
  tokenFor,
  startServer,
  call,
  uid,
} from '../helpers/fixtures';
import prisma from '../../../lib/prisma';
import { getUniqueConstraintColumns } from '../../../modules/franchise/franchise.service';

requireTestDatabase();
console.log = () => {};

let srv: { base: string; close: () => Promise<void> };
let hq: any, sa: any, A: any, B: any, faA: any, faB: any;
const api = (method: string, url: string, user: any, body?: any) =>
  call(srv.base, method, url, tokenFor(user), body);
const ok = (res: any, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};

before(async () => {
  hq = await ensureHq();
  sa = await createUser('SUPER_ADMIN', null);
  A = await createFranchise('FR-A');
  B = await createFranchise('FR-B');
  faA = await createUser('FRANCHISE_ADMIN', A.id);
  faB = await createUser('FRANCHISE_ADMIN', B.id);
  srv = await startServer();
});

after(async () => {
  await srv?.close();
});

test('1. an approved stock request becomes one franchise order', async () => {
  const P = '/api/franchise/product-requests';
  const product = await prisma.product.create({ data: { name: `Pack ${uid()}`, sku: `FG-${uid().toUpperCase()}`, basePrice: 100, taxPercent: 5, productType: 'FINISHED_GOOD', category: 'FINISHED_GOOD' } });
  await prisma.inventoryItem.create({ data: { name: product.name, sku: product.sku!, category: 'FINISHED_GOOD', currentStock: 0, unit: 'PC', customerPrice: 100, franchisePrice: 60, gstRate: 5, franchiseId: null } });
  const line = (requestedQuantity: any) => ({ productId: product.id, productName: product.name, unit: 'PC', requestedQuantity });

  for (const products of [undefined, [], [line(0)], [line(-2)], [line('abc')], [line(1.5)], [{ ...line(1), productId: uid() }], [line(1), line(2)]]) {
    assert.equal((await api('POST', P, faA, { products })).status, 400, JSON.stringify(products));
  }
  // The same body the request screens send.
  const body = { franchiseId: A.id, requestNotes: 'Morning slot', requiredByDate: '2027-01-30', products: [line(5)] };
  const first = ok(await api('POST', P, faA, body), 201);
  const second = ok(await api('POST', P, faA, body), 201);
  const mine = ok(await api('GET', P, faA));
  assert.deepEqual(mine.map((r: any) => [r.requestNotes, r.requiredByDate, r.products[0].requestedQuantity]), [['Morning slot', '2027-01-30', 5], ['Morning slot', '2027-01-30', 5]]);
  assert.equal(ok(await api('GET', P, faB)).length, 0);

  // Only HQ decides, only the branch itself cancels, and only while it is pending.
  assert.equal((await api('PATCH', `${P}/${first.id}/approve`, faA, {})).status, 403);
  assert.equal((await api('PATCH', `${P}/${second.id}/cancel`, faB, {})).status, 404);
  assert.equal(ok(await api('PATCH', `${P}/${second.id}/cancel`, faA, { cancellationReason: 'Not needed' })).status, 'CANCELLED');
  assert.equal((await api('PATCH', `${P}/${second.id}/approve`, sa, {})).status, 409);
  assert.equal((await api('PATCH', `${P}/${uid()}`, sa, { status: 'APPROVED' })).status, 404);

  // Two approvals at once place one order, for the approved quantity.
  const approve = () => api('PATCH', `${P}/${first.id}/approve`, sa, { adminResponse: 'Four now', items: [{ productId: product.id, approvedQuantity: 4 }] });
  const both = await Promise.all([approve(), approve()]);
  assert.deepEqual(both.map(r => r.status).sort(), [200, 409], JSON.stringify(both.map(r => r.body)));
  const orders = await prisma.franchiseOrder.findMany({ where: { franchiseId: A.id }, include: { items: true } });
  assert.deepEqual(orders.map(o => [o.items[0].quantity, o.totalAmount]), [[4, 240]]);

  // From here the request follows its order; it cannot be dispatched on its own.
  assert.equal((await api('PATCH', `${P}/${first.id}`, sa, { status: 'DISPATCHED' })).status, 409);
  await prisma.franchiseOrder.update({ where: { id: orders[0].id }, data: { status: 'DISPATCHED' } });
  const after = ok(await api('GET', P, faA)).find((r: any) => r.id === first.id);
  assert.deepEqual([after.status, after.orderNumber, after.products[0].approvedQuantity], ['DISPATCHED', orders[0].orderNumber, 4]);

  const third = ok(await api('POST', P, faA, body), 201);
  assert.equal((await api('PATCH', `${P}/${third.id}/reject`, sa, {})).status, 400);
  assert.equal(ok(await api('PATCH', `${P}/${third.id}/reject`, sa, { rejectionReason: 'No stock' })).rejectionReason, 'No stock');
});

test('2. franchise P2002 helper handles classic + Prisma 7 driver-adapter shapes on create and update', async () => {
  // Helper extraction checks for both meta.target and driverAdapterError.cause.constraint
  assert.deepEqual(getUniqueConstraintColumns({ meta: { target: ['phone'] } }), ['phone']);
  assert.deepEqual(
    getUniqueConstraintColumns({ meta: { driverAdapterError: { cause: { constraint: { fields: ['"phone"'] } } } } }),
    ['phone']
  );
  assert.deepEqual(
    getUniqueConstraintColumns({ meta: { driverAdapterError: { cause: { constraint: { index: 'User_phone_key' } } } } }),
    ['User_phone_key']
  );

  // Real DB duplicate phone through POST /api/franchise -> 409 fieldErrors.contactNum (not 500)
  const phone = `9${Math.floor(1e8 + Math.random() * 9e8)}`;
  const f1 = ok(
    await api('POST', '/api/franchise', sa, {
      name: `Branch One ${uid()}`,
      location: 'City A',
      ownerName: 'Owner One',
      contactNum: phone,
      adminUser: { email: `b1-${uid()}@test.local`, password: 'Password@123' },
    }),
    201
  );
  assert.ok(f1.id);

  const dupPhone = await api('POST', '/api/franchise', sa, {
    name: `Branch Two ${uid()}`,
    location: 'City B',
    ownerName: 'Owner Two',
    contactNum: phone,
    adminUser: { email: `b2-${uid()}@test.local`, password: 'Password@123' },
  });
  assert.equal(dupPhone.status, 409, JSON.stringify(dupPhone.body));
  assert.ok(dupPhone.body?.fieldErrors?.contactNum);

  const knownEmail = `dup-${uid()}@test.local`;
  ok(
    await api('POST', '/api/franchise', sa, {
      name: `Branch Four ${uid()}`,
      location: 'City D',
      ownerName: 'Owner Four',
      contactNum: `9${Math.floor(1e8 + Math.random() * 9e8)}`,
      adminUser: { email: knownEmail, password: 'Password@123' },
    }),
    201
  );
  const dupEmailRes = await api('POST', '/api/franchise', sa, {
    name: `Branch Five ${uid()}`,
    location: 'City E',
    ownerName: 'Owner Five',
    contactNum: `9${Math.floor(1e8 + Math.random() * 9e8)}`,
    adminUser: { email: knownEmail, password: 'Password@123' },
  });
  assert.equal(dupEmailRes.status, 409);
  assert.ok(dupEmailRes.body?.fieldErrors?.email);

  // Branch updating its own profile handles driver-adapter P2002 on phone and other constraints cleanly
  const origTx = prisma.$transaction;
  try {
    (prisma as any).$transaction = async () => {
      throw {
        code: 'P2002',
        message: 'Raw Postgres unique_violation text should never leak',
        meta: { driverAdapterError: { cause: { constraint: { fields: ['phone'] } } } },
      };
    };
    const resPhone = await api('PATCH', `/api/franchise/${A.id}`, faA, { contactNum: phone });
    assert.equal(resPhone.status, 409);
    assert.ok(resPhone.body?.fieldErrors?.contactNum);

    (prisma as any).$transaction = async () => {
      throw {
        code: 'P2002',
        message: 'Raw Postgres unique_violation text should never leak',
        meta: { driverAdapterError: { cause: { constraint: { index: 'Some_other_unique_idx' } } } },
      };
    };
    const resOther = await api('PATCH', `/api/franchise/${A.id}`, faA, { name: 'Updated Name' });
    assert.equal(resOther.status, 409);
    assert.match(resOther.body?.error || '', /already exists/i);
    assert.ok(!String(resOther.body?.error || '').includes('Raw Postgres'));
  } finally {
    (prisma as any).$transaction = origTx;
  }
});

test('3. warehouse assignBin validates quantity, ownership, batch, unbinned stock, locks row, and records userId', async () => {
  const whA = await prisma.warehouse.create({
    data: { name: `WH-A-${uid()}`, nameKey: `wha${uid()}`, code: `WHA-${uid()}`, type: 'FRANCHISE', status: 'ACTIVE' },
  });
  const whB = await prisma.warehouse.create({
    data: { name: `WH-B-${uid()}`, nameKey: `whb${uid()}`, code: `WHB-${uid()}`, type: 'FRANCHISE', status: 'ACTIVE' },
  });
  const whHQ = await prisma.warehouse.create({
    data: { name: `WH-HQ-${uid()}`, nameKey: `whhq${uid()}`, code: `WHHQ-${uid()}`, type: 'MAIN', status: 'ACTIVE' },
  });
  const prevHqWarehouseId = hq.primaryWarehouseId ?? null;
  await prisma.franchise.update({ where: { id: A.id }, data: { primaryWarehouseId: whA.id } });
  await prisma.franchise.update({ where: { id: B.id }, data: { primaryWarehouseId: whB.id } });
  await prisma.franchise.update({ where: { id: hq.id }, data: { primaryWarehouseId: whHQ.id } });

  try {
    const binA = await prisma.warehouseBin.create({ data: { warehouseId: whA.id, code: `A1-${uid()}` } });
    const binHQ = await prisma.warehouseBin.create({ data: { warehouseId: whHQ.id, code: `HQ1-${uid()}` } });

    const itemA = await prisma.inventoryItem.create({
      data: { name: `Item A ${uid()}`, sku: `SKUA-${uid()}`, category: 'FINISHED_GOOD', unit: 'PC', currentStock: 60, franchiseId: A.id },
    });
    const itemB = await prisma.inventoryItem.create({
      data: { name: `Item B ${uid()}`, sku: `SKUB-${uid()}`, category: 'FINISHED_GOOD', unit: 'PC', currentStock: 10, franchiseId: B.id },
    });
    const itemHQNull = await prisma.inventoryItem.create({
      data: { name: `Item HQ Null ${uid()}`, sku: `SKUHQN-${uid()}`, category: 'FINISHED_GOOD', unit: 'PC', currentStock: 10, franchiseId: null },
    });
    const itemHQId = await prisma.inventoryItem.create({
      data: { name: `Item HQ Id ${uid()}`, sku: `SKUHQI-${uid()}`, category: 'FINISHED_GOOD', unit: 'PC', currentStock: 10, franchiseId: hq.id },
    });

    const batchA = await prisma.inventoryBatch.create({
      data: { inventoryItemId: itemA.id, batchNumber: `BA-${uid()}`, initialQty: 10, currentQty: 10, warehouseId: whA.id, status: 'APPROVED' },
    });
    const batchB = await prisma.inventoryBatch.create({
      data: { inventoryItemId: itemB.id, batchNumber: `BB-${uid()}`, initialQty: 10, currentQty: 10, warehouseId: whB.id, status: 'APPROVED' },
    });

    // Unbinned stock in whA = 10: 60 came in, and 50 left on a movement that names no warehouse (it counts for the owner's main warehouse)
    await prisma.stockMovement.create({
      data: { itemId: itemA.id, movementType: 'PURCHASE_IN', quantity: 60, baseQty: 60, warehouseId: whA.id, batchId: batchA.id, binId: null },
    });
    await prisma.stockMovement.create({
      data: { itemId: itemA.id, movementType: 'SALES_OUT', quantity: -50, baseQty: -50, warehouseId: null, batchId: batchA.id, binId: null },
    });
    await prisma.stockMovement.create({
      data: { itemId: itemHQNull.id, movementType: 'PURCHASE_IN', quantity: 10, baseQty: 10, warehouseId: whHQ.id, binId: null },
    });
    await prisma.stockMovement.create({
      data: { itemId: itemHQId.id, movementType: 'PURCHASE_IN', quantity: 10, baseQty: 10, warehouseId: whHQ.id, binId: null },
    });

    // Bad quantities -> 400
    for (const q of [-5, 0, 'bad', null, true]) {
      const res = await api('POST', `/api/warehouse/${whA.id}/assign-bin`, faA, {
        itemId: itemA.id,
        batchId: batchA.id,
        quantity: q,
        newBinId: binA.id,
      });
      assert.equal(res.status, 400, `Expected 400 for qty=${String(q)}`);
    }

    // Non-existent item -> 404
    const noItem = await api('POST', `/api/warehouse/${whA.id}/assign-bin`, faA, {
      itemId: `missing-${uid()}`,
      quantity: 1,
      newBinId: binA.id,
    });
    assert.equal(noItem.status, 404);

    // Ownership mismatches -> 403
    assert.equal(
      (await api('POST', `/api/warehouse/${whA.id}/assign-bin`, faA, { itemId: itemB.id, quantity: 1, newBinId: binA.id })).status,
      403
    );
    assert.equal(
      (await api('POST', `/api/warehouse/${whA.id}/assign-bin`, faA, { itemId: itemHQNull.id, quantity: 1, newBinId: binA.id })).status,
      403
    );
    assert.equal(
      (await api('POST', `/api/warehouse/${whHQ.id}/assign-bin`, sa, { itemId: itemA.id, quantity: 1, newBinId: binHQ.id })).status,
      403
    );

    // HQ warehouse accepts both franchiseId: null and franchiseId: hq.id items
    ok(await api('POST', `/api/warehouse/${whHQ.id}/assign-bin`, sa, { itemId: itemHQNull.id, quantity: 2, newBinId: binHQ.id }), 200);
    ok(await api('POST', `/api/warehouse/${whHQ.id}/assign-bin`, sa, { itemId: itemHQId.id, quantity: 2, newBinId: binHQ.id }), 200);

    // Batch mismatch -> 400
    const wrongBatch = await api('POST', `/api/warehouse/${whA.id}/assign-bin`, faA, {
      itemId: itemA.id,
      batchId: batchB.id,
      quantity: 1,
      newBinId: binA.id,
    });
    assert.equal(wrongBatch.status, 400);

    // Exceeding unbinned stock (10, after the 50 that left with warehouseId: null) -> 400 with exact message
    const overRes = await api('POST', `/api/warehouse/${whA.id}/assign-bin`, faA, {
      itemId: itemA.id,
      batchId: batchA.id,
      quantity: 11,
      newBinId: binA.id,
    });
    assert.equal(overRes.status, 400);
    assert.equal(overRes.body?.error, 'Only 10 is not yet in a bin');

    // Valid assign records createdBy = user.userId
    ok(
      await api('POST', `/api/warehouse/${whA.id}/assign-bin`, faA, {
        itemId: itemA.id,
        batchId: batchA.id,
        quantity: 4,
        newBinId: binA.id,
      }),
      200
    );
    const assignMovement = await prisma.stockMovement.findFirst({
      where: { itemId: itemA.id, warehouseId: whA.id, binId: binA.id, referenceType: 'BIN_ASSIGNMENT' },
    });
    assert.equal(assignMovement?.createdBy, faA.id);

    // Parallel assign race on remaining 6: two concurrent requests of 4 -> 1 succeeds, 1 fails with "Only 2 is not yet in a bin"
    const [r1, r2] = await Promise.all([
      api('POST', `/api/warehouse/${whA.id}/assign-bin`, faA, { itemId: itemA.id, batchId: batchA.id, quantity: 4, newBinId: binA.id }),
      api('POST', `/api/warehouse/${whA.id}/assign-bin`, faA, { itemId: itemA.id, batchId: batchA.id, quantity: 4, newBinId: binA.id }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    assert.deepEqual(statuses, [200, 400], JSON.stringify([r1.body, r2.body]));
    const failed = r1.status === 400 ? r1 : r2;
    assert.equal(failed.body?.error, 'Only 2 is not yet in a bin');
  } finally {
    await prisma.franchise.update({ where: { id: hq.id }, data: { primaryWarehouseId: prevHqWarehouseId } });
  }
});

test('4. parallel setupWarehouse calls create only one warehouse and return it to every caller', async () => {
  const C = await createFranchise('FR-C');
  const faC = await createUser('FRANCHISE_ADMIN', C.id);
  const tag = uid();
  const names = [`Setup WH 1 ${tag}`, `Setup WH 2 ${tag}`, `Setup WH 3 ${tag}`];

  const results = await Promise.all(
    names.map((name) => api('POST', '/api/franchise/warehouse/setup', faC, { name, location: 'City C' }))
  );
  for (const res of results) {
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.ok(res.body?.id);
  }
  const ids = new Set(results.map((r) => r.body.id));
  assert.equal(ids.size, 1);

  const createdCount = await prisma.warehouse.count({ where: { name: { in: names } } });
  assert.equal(createdCount, 1);

  const refreshed = await prisma.franchise.findUniqueOrThrow({ where: { id: C.id } });
  assert.equal(refreshed.primaryWarehouseId, results[0].body.id);
});
