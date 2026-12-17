// Every branch buys from its own vendors, in its own books: vendors, purchase
// requests, orders, receipts, bills, payments, returns, ledger and reports.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, ensureHq, createFranchise, createUser, tokenFor, startServer, call, uid } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';
import { InventoryService } from '../../../modules/inventory/inventory.service';
import { purchaseBusinessDate } from '../../../modules/procurement/purchase-dates';

requireTestDatabase();
console.log = () => {};

let srv: { base: string; close: () => Promise<void> };
type Books = { user: any; franchise: any; vendor: any; warehouse: any; account: any; material: any; po?: any; grn?: any; bill?: any; ret?: any; pr?: any; payment?: any };
let sa: any, hq: Books, a: Books, b: Books;
const exp = new Date(Date.now() + 180 * 86400000).toISOString();
const api = (method: string, url: string, user: any, body?: any) => call(srv.base, method, url, tokenFor(user), body);
const ok = (res: any, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const ids = (rows: any[]) => rows.map(r => r.id).sort();
const phone = () => String(9000000000 + Math.floor(Math.random() * 99999999));
const vendorBody = (name: string) => ({ name, contact: phone(), address: '1 Market Road', state: 'Tamil Nadu' });

async function books(name: string, franchise: any, user: any, owner: string | null): Promise<Books> {
  const whName = `${name} WH ${uid()}`;
  const warehouse = await prisma.warehouse.create({ data: { name: whName, nameKey: whName.toLowerCase(), code: `WH-${uid()}`, status: 'ACTIVE' } as any });
  if (owner) await prisma.franchise.update({ where: { id: owner }, data: { primaryWarehouseId: warehouse.id } });
  const account = await prisma.account.create({ data: { name: `${name} Cash ${uid()}`, type: 'CASH', balance: 100000, franchiseId: franchise?.id ?? null } as any });
  const vendor = ok(await api('POST', '/api/vendors', user, vendorBody(`${name} Vendor ${uid()}`)), 201);
  const material = ok(await api('POST', '/api/raw-materials', user, { name: `Rice ${uid()}`, sku: `RM-${uid().toUpperCase()}`, unit: 'KG', category: 'RAW_MATERIAL', gstRate: 5 }), 201);
  return { user, franchise, vendor, warehouse, account, material };
}
const order = (x: Books, extra: any = {}) => ({ vendorId: x.vendor.id, warehouseId: x.warehouse.id, expectedDeliveryDate: purchaseBusinessDate(), status: 'APPROVED', items: [{ inventoryItemId: x.material.id, quantity: 10, price: 100, gstRate: 5, unit: 'KG' }], ...extra });

before(async () => {
  const hqFr = await ensureHq();
  sa = await createUser('SUPER_ADMIN', null);
  srv = await startServer();
  hq = await books('HQ', null, sa, null);
  const A = await createFranchise('FR-A');
  const B = await createFranchise('FR-B');
  a = await books('A', A, await createUser('FRANCHISE_ADMIN', A.id), A.id);
  b = await books('B', B, await createUser('FRANCHISE_ADMIN', B.id), B.id);
  assert.ok(hqFr);
});
after(async () => { await srv?.close(); });

test('1. each branch runs a whole purchase in its own books', async () => {
  for (const x of [hq, a, b]) {
    assert.equal(x.vendor.franchiseId, x.franchise?.id ?? null);
    assert.equal(x.material.franchiseId, x.franchise?.id ?? null);
    x.pr = ok(await api('POST', '/api/purchase-requests', x.user, { items: [{ inventoryItemId: x.material.id, quantity: 10, unit: 'KG' }] }), 201);
    x.po = ok(await api('POST', '/api/purchase-orders', x.user, order(x)), 201);
    const received = ok(await api('POST', `/api/purchase-orders/${x.po.id}/grns`, x.user, { items: [{ poItemId: x.po.poItems[0].id, receivedQty: 10, expDate: exp, ...(x === hq ? { warehouseId: x.warehouse.id } : {}) }] }), 201);
    x.grn = received.grn;
    assert.equal(x.grn.items[0].warehouseId, x.warehouse.id, 'goods go into the branch warehouse');
    assert.equal(await InventoryService.computeStock(x.material.id), 10);
    x.bill = await prisma.vendorInvoice.findFirstOrThrow({ where: { grnId: x.grn.id } });
    assert.equal(x.bill.amount, 1050);
    x.payment = ok(await api('POST', `/api/vendors/${x.vendor.id}/payment`, x.user, { amount: 500, accountId: x.account.id, paymentMode: 'CASH', vendorInvoiceId: x.bill.id, note: 'part' }));
    assert.equal((await prisma.account.findUniqueOrThrow({ where: { id: x.account.id } })).balance, 99500);
    x.ret = ok(await api('POST', '/api/purchase/returns', x.user, { vendorId: x.vendor.id, procurementOrderId: x.po.id, reason: 'Damaged', items: [{ itemName: x.material.name, quantity: 2, unit: 'KG', rate: 1 }] }), 201);
    ok(await api('PATCH', `/api/purchase/returns/${x.ret.id}`, x.user, { status: 'COMPLETED', reason: 'Damaged' }));
    assert.equal(await InventoryService.computeStock(x.material.id), 8);
    assert.equal(ok(await api('GET', `/api/vendors/${x.vendor.id}`, x.user)).balance, 340); // 1050 - 500 - 210
  }
});

test('2. lists: a branch sees only its own; HQ sees its own, one branch, or all', async () => {
  const lists: Array<[string, (x: Books) => string]> = [
    ['/api/vendors', x => x.vendor.id], ['/api/purchase-orders', x => x.po.id], ['/api/grn', x => x.grn.id],
    ['/api/vendor-invoices', x => x.bill.id], ['/api/purchase/returns', x => x.ret.id], ['/api/purchase-requests', x => x.pr.id],
  ];
  for (const [url, id] of lists) {
    for (const x of [a, b]) {
      assert.deepEqual(ids(ok(await api('GET', url, x.user))), [id(x)], url);
      // Asking for another scope changes nothing for a branch.
      for (const other of ['all', 'hq', a.franchise.id, b.franchise.id]) {
        assert.deepEqual(ids(ok(await api('GET', `${url}?franchiseId=${other}`, x.user))), [id(x)], `${url} ${other}`);
      }
    }
    const own = ids(ok(await api('GET', url, sa)));
    assert.ok(own.includes(id(hq)) && !own.includes(id(a)) && !own.includes(id(b)), url);
    assert.deepEqual(ids(ok(await api('GET', `${url}?franchiseId=${a.franchise.id}`, sa))), [id(a)], url);
    const all = ids(ok(await api('GET', `${url}?franchiseId=all`, sa)));
    assert.ok([hq, a, b].every(x => all.includes(id(x))), url);
  }
  const s = ok(await api('GET', '/api/vendors/summary', a.user));
  assert.deepEqual([s.totalVendors, s.totalOwed], [1, 340]);
  assert.deepEqual(ids(ok(await api('GET', '/api/vendors/filter', b.user))), [b.vendor.id]);
  assert.deepEqual(ids(ok(await api('GET', '/api/raw-materials', a.user))), [a.material.id]);
});

test('3. no branch can open, change or delete another branch\'s (or HQ\'s) purchase records', async () => {
  for (const x of [hq, b]) {
    const v = x.vendor.id, po = x.po.id, g = x.grn.id, bill = x.bill.id, r = x.ret.id, pr = x.pr.id, m = x.material.id;
    const calls: Array<[string, string, any?]> = [
      ['GET', `/api/vendors/${v}`], ['PATCH', `/api/vendors/${v}`, { name: 'Taken' }], ['DELETE', `/api/vendors/${v}`],
      ['GET', `/api/vendors/${v}/ledger`], ['GET', `/api/vendors/${v}/returnable-materials`], ['GET', `/api/vendors/${v}/aging`], ['GET', `/api/vendors/${v}/balance`],
      ['POST', `/api/vendors/${v}/payment`, { amount: 10, accountId: a.account.id }], ['POST', `/api/vendors/${v}/adjustment`, { amount: 10, type: 'DEBIT' }],
      ['POST', '/api/vendors/link-material', { vendorId: v, materialId: a.material.id }], ['POST', '/api/vendors/link-material', { vendorId: a.vendor.id, materialId: m }],
      ['GET', `/api/purchase-orders/${po}`], ['PATCH', `/api/purchase-orders/${po}`, { notes: 'x' }], ['PATCH', `/api/purchase-orders/${po}/approve`], ['PATCH', `/api/purchase-orders/${po}/advance`, { amount: 1, accountId: a.account.id }],
      ['PATCH', `/api/purchase-orders/${po}/cancel`, { reason: 'x' }], ['PATCH', `/api/purchase-orders/${po}/short-close`, { reason: 'x' }], ['DELETE', `/api/purchase-orders/${po}`], ['POST', `/api/purchase-orders/${po}/apply-advance`],
      ['GET', `/api/purchase-orders/${po}/summary`], ['GET', `/api/purchase-orders/${po}/pending-items`], ['GET', `/api/purchase-orders/${po}/grns`], ['POST', `/api/purchase-orders/${po}/grns`, { items: [] }],
      ['GET', `/api/grn/po/${po}/remaining`], ['POST', `/api/grn/from-po/${po}`, { items: [] }], ['GET', `/api/grn/${g}`], ['PATCH', `/api/grn/${g}/approve`], ['PATCH', `/api/grn/${g}/cancel`, { reason: 'x' }],
      ['POST', `/api/vendor-invoices/${bill}/match`], ['POST', `/api/vendor-invoices/${bill}/approve`], ['PATCH', `/api/vendor-invoices/${bill}/status`, { status: 'PAID' }],
      ['POST', '/api/vendor-invoices', { vendorId: v, amount: 10 }], ['POST', '/api/vendor-invoices', { vendorId: a.vendor.id, poId: po, amount: 10 }], ['POST', '/api/vendor-invoices', { vendorId: a.vendor.id, grnId: g, amount: 10 }],
      ['PATCH', `/api/purchase/returns/${r}`, { status: 'CANCELLED' }], ['POST', '/api/purchase/returns', { vendorId: v, reason: 'x', items: [{ itemName: x.material.name, quantity: 1 }] }], ['POST', '/api/purchase/returns', { vendorId: a.vendor.id, procurementOrderId: po, reason: 'x', items: [{ itemName: a.material.name, quantity: 1 }] }],
      ['GET', `/api/purchase-requests/${pr}`], ['PATCH', `/api/purchase-requests/${pr}/status`, { status: 'APPROVED' }], ['DELETE', `/api/purchase-requests/${pr}`],
      ['GET', `/api/raw-materials/${m}`], ['GET', `/api/raw-materials/${m}/lots`], ['PATCH', `/api/raw-materials/${m}`, { name: 'Taken' }], ['PATCH', `/api/raw-materials/${m}/deactivate`], ['DELETE', `/api/raw-materials/${m}`],
      ['POST', '/api/purchase-orders', order(x)], ['POST', '/api/purchase-orders', order(a, { warehouseId: x.warehouse.id })],
      ['POST', '/api/purchase-orders', order(a, { advancePayment: { amount: 10, accountId: x.account.id } })], ['PATCH', `/api/purchase-orders/${a.po.id}`, { vendorId: v }],
      ['POST', `/api/vendors/${a.vendor.id}/payment`, { amount: 10, accountId: x.account.id }], ['POST', `/api/vendors/${a.vendor.id}/payment`, { amount: 10, accountId: a.account.id, vendorInvoiceId: bill }],
      ['POST', '/api/accounting/payments', { amount: 10, flow: 'OUT', method: 'CASH', sourceAccount: a.account.id, entityType: 'VENDOR', entityId: v }],
      ['POST', '/api/accounting/payments', { amount: 10, flow: 'OUT', method: 'CASH', sourceAccount: a.account.id, entityType: 'VENDOR', entityId: a.vendor.id, vendorInvoiceId: bill }],
    ];
    for (const [method, url, body] of calls) {
      const res = await api(method, url, a.user, body);
      assert.equal(res.status, 403, `${method} ${url} ${JSON.stringify(body)} -> ${res.status} ${JSON.stringify(res.body)}`);
    }
    if (x === b) assert.equal((await api('POST', '/api/purchase-orders', a.user, order(a, { items: [{ inventoryItemId: m, quantity: 1, price: 1 }] }))).status, 403);
  }
  for (const x of [hq, b]) {
    const v = await prisma.vendor.findUniqueOrThrow({ where: { id: x.vendor.id } });
    assert.deepEqual([v.name, v.status], [x.vendor.name, 'ACTIVE']);
    assert.equal((await prisma.purchaseRequest.findUniqueOrThrow({ where: { id: x.pr.id } })).status, 'PENDING_APPROVAL');
    assert.equal((await prisma.account.findUniqueOrThrow({ where: { id: x.account.id } })).balance, 99500);
  }
});

test('4. the branch in the request body is ignored for a branch and checked for HQ', async () => {
  const v = ok(await api('POST', '/api/vendors', a.user, { ...vendorBody(`Mine ${uid()}`), franchiseId: b.franchise.id }), 201);
  assert.equal(v.franchiseId, a.franchise.id);
  const po = ok(await api('POST', '/api/purchase-orders', a.user, order(a, { franchiseId: b.franchise.id })), 201);
  assert.equal(po.franchiseId, a.franchise.id);
  ok(await api('DELETE', `/api/vendors/${v.id}`, a.user));
  // HQ raising an order on a branch's vendor: it is the branch's order.
  const forBranch = ok(await api('POST', '/api/purchase-orders', sa, order(b)), 201);
  assert.equal(forBranch.franchiseId, b.franchise.id);
  assert.equal((await api('POST', '/api/purchase-orders', sa, order(b, { franchiseId: a.franchise.id }))).status, 403);
  assert.equal((await api('POST', '/api/purchase-orders', sa, order(b, { warehouseId: hq.warehouse.id }))).status, 403);
  // Nobody pays a branch's vendor from another branch's cash.
  const wrong = await api('POST', `/api/vendors/${b.vendor.id}/payment`, sa, { amount: 10, accountId: hq.account.id, paymentMode: 'CASH' });
  assert.equal(wrong.status, 400);
  assert.match(JSON.stringify(wrong.body), /different branch/);
  assert.equal((await prisma.account.findUniqueOrThrow({ where: { id: hq.account.id } })).balance, 99500);
  for (const id of [po.id, forBranch.id]) ok(await api('PATCH', `/api/purchase-orders/${id}/cancel`, sa, { reason: 'test' }));
});

test('5. a branch cannot buy finished products by any route', async () => {
  const name = `Puttu Podi ${uid()}`;
  const product = await prisma.product.create({ data: { name, sku: `FG-${uid().toUpperCase()}`, basePrice: 100, productType: 'FINISHED_GOOD', category: 'FINISHED_GOOD' } });
  const fg = await prisma.inventoryItem.create({ data: { name, sku: product.sku!, category: 'FINISHED_GOOD', currentStock: 0, unit: 'PC', franchiseId: a.franchise.id } });
  const line = { quantity: 1, price: 10, unit: 'PC', gstRate: 5 };
  const refused = async (method: string, url: string, body: any, user = a.user) => {
    const res = await api(method, url, user, body);
    assert.equal(res.status, 400, `${url} ${JSON.stringify(body)} -> ${res.status} ${JSON.stringify(res.body)}`);
    assert.match(JSON.stringify(res.body), /only from HQ/, url);
  };
  for (const user of [a.user, sa]) {
    await refused('POST', '/api/purchase-orders', order(a, { items: [{ ...line, inventoryItemId: fg.id }] }), user);
    await refused('POST', '/api/purchase-orders', order(a, { purchaseType: 'FINISHED_GOOD', items: [{ ...line, inventoryItemId: fg.id }] }), user);
    await refused('POST', '/api/purchase-orders', order(a, { purchaseType: 'FINISHED_GOOD', items: [{ ...line, productId: product.id }] }), user);
    await refused('POST', '/api/purchase-orders', order(a, { items: [{ ...line, productId: product.id, isBulk: true }] }), user);
    await refused('POST', '/api/purchase-orders', order(a, { items: [{ ...line, inventoryItemId: a.material.id, productId: product.id }] }), user);
    await refused('POST', '/api/vendor-invoices', { vendorId: a.vendor.id, amount: 10, items: [{ itemName: name.toUpperCase(), quantity: 1, price: 10 }] }, user);
    await refused('POST', '/api/vendor-invoices', { vendorId: a.vendor.id, amount: 10, items: [{ inventoryItemId: fg.id, quantity: 1, price: 10 }] }, user);
  }
  await refused('POST', '/api/raw-materials', { name, unit: 'PC', category: 'RAW_MATERIAL' });
  await refused('POST', '/api/raw-materials', { name: `New ${uid()}`, unit: 'PC', category: 'FINISHED_GOOD' });
  await refused('PATCH', `/api/raw-materials/${a.material.id}`, { name });
  await refused('PATCH', `/api/raw-materials/${a.material.id}`, { category: 'FINISHED_GOOD' });
  assert.equal((await api('PATCH', `/api/raw-materials/${fg.id}`, a.user, { name: 'Own pack' })).status, 403);
  await refused('POST', '/api/purchase-requests', { items: [{ inventoryItemId: fg.id, quantity: 1 }] });
  await refused('POST', '/api/inventory/items', { name, unit: 'PC', category: 'FINISHED_GOOD', initialStock: 50, franchiseId: a.franchise.id }, sa);
  await refused('POST', '/api/inventory/stock-in', { itemId: fg.id, quantity: 5, unit: 'PC' }, sa);

  // An order edited into one, or pointed at one behind the API's back, is refused too.
  // The order form sends the material's id as productId too.
  const formLines = { items: [{ ...line, unit: 'KG', inventoryItemId: a.material.id, productId: a.material.id, isBulk: false }] };
  const po = ok(await api('POST', '/api/purchase-orders', a.user, order(a, formLines)), 201);
  ok(await api('PATCH', `/api/purchase-orders/${po.id}`, a.user, formLines));
  await refused('PATCH', `/api/purchase-orders/${po.id}`, { items: [{ ...line, inventoryItemId: fg.id }] });
  await refused('PATCH', `/api/purchase-orders/${po.id}`, { purchaseType: 'FINISHED_GOOD' });
  await prisma.procurementOrderItem.updateMany({ where: { procurementOrderId: po.id } as any, data: { inventoryItemId: fg.id, itemName: name, unit: 'PC' } }).catch(() => prisma.procurementOrderItem.updateMany({ where: { poId: po.id } as any, data: { inventoryItemId: fg.id, itemName: name, unit: 'PC' } }));
  const poItem = (await prisma.procurementOrder.findUniqueOrThrow({ where: { id: po.id }, include: { poItems: true } })).poItems[0];
  assert.equal(poItem.inventoryItemId, fg.id);
  for (const post of [true, false]) await refused('POST', `/api/purchase-orders/${po.id}/grns`, { post, items: [{ poItemId: poItem.id, receivedQty: 1, expDate: exp }] });
  assert.equal(await InventoryService.computeStock(fg.id), 0);
  // HQ still buys finished goods from its own vendors.
  ok(await api('POST', '/api/purchase-orders', sa, order(hq, { purchaseType: 'FINISHED_GOOD', items: [{ ...line, productId: product.id }] })), 201);
});

test('6. a material picked from HQ\'s list is received into the branch\'s own stock', async () => {
  const before = await InventoryService.computeStock(hq.material.id);
  const po = ok(await api('POST', '/api/purchase-orders', sa, order(b, { items: [{ inventoryItemId: hq.material.id, quantity: 4, price: 90, gstRate: 5, unit: 'KG' }] })), 201);
  const own = await prisma.inventoryItem.findUniqueOrThrow({ where: { id: po.poItems[0].inventoryItemId } });
  assert.deepEqual([own.franchiseId, own.sku, own.costPrice], [b.franchise.id, hq.material.sku, 0]);
  const receive = (warehouseId?: string) => api('POST', `/api/purchase-orders/${po.id}/grns`, sa, { items: [{ poItemId: po.poItems[0].id, receivedQty: 4, expDate: exp, warehouseId }] });
  assert.equal((await receive(hq.warehouse.id)).status, 400);
  ok(await receive(), 201);
  assert.equal(await InventoryService.computeStock(own.id), 4);
  assert.equal(await InventoryService.computeStock(hq.material.id), before);
});

test('7. two branches may use the same vendor bill number; one vendor may not', async () => {
  const invoiceNumber = `INV-${uid()}`;
  const bill = (x: Books) => api('POST', '/api/vendor-invoices', x.user, { vendorId: x.vendor.id, invoiceNumber, amount: 100, items: [{ itemName: 'Shop cleaning', quantity: 1, price: 100 }] });
  const first = ok(await bill(a), 201);
  ok(await bill(b), 201);
  assert.equal((await bill(a)).status, 400);
  const po = await prisma.procurementOrder.findUniqueOrThrow({ where: { id: first.poId } });
  assert.equal(po.franchiseId, a.franchise.id);
});

test('9. a branch\'s payment list has its own vendor payments and no other\'s', async () => {
  for (const x of [a, b]) {
    const listed = ok(await api('GET', '/api/accounting/payments', x.user));
    const paid = listed.payments.filter((p: any) => p.entityType === 'VENDOR');
    assert.ok(paid.length > 0);
    assert.ok(paid.every((p: any) => p.entityId === x.vendor.id), JSON.stringify(paid.map((p: any) => p.entityId)));
  }
});

test('8. HQ\'s branch filter: hq, one branch, all', async () => {
  const has = (rows: any[], x: any) => rows.some(r => r.id === x.id);
  for (const url of ['/api/raw-materials', '/api/accounts']) {
    const pick = (x: Books) => url === '/api/accounts' ? x.account : x.material;
    const seen = async (q: string, user = sa) => { const rows = ok(await api('GET', url + q, user)); return [hq, a, b].map(x => has(rows, pick(x))); };
    assert.deepEqual(await seen(''), [true, false, false], url);
    assert.deepEqual(await seen('?franchiseId=hq'), [true, false, false], url);
    assert.deepEqual(await seen(`?franchiseId=${a.franchise.id}`), [false, true, false], url);
    assert.deepEqual(await seen('?franchiseId=all'), [true, true, true], url);
    assert.deepEqual(await seen('?franchiseId=all', b.user), [false, false, true], url);
  }
  const warehouses = async (q: string, user = sa) => ok(await api('GET', `/api/warehouses${q}`, user)).map((w: any) => w.id);
  assert.deepEqual(await warehouses(`?franchiseId=${a.franchise.id}`), [a.warehouse.id]);
  assert.deepEqual(await warehouses(`?franchiseId=${a.franchise.id}`, b.user), [b.warehouse.id]);
  assert.ok(!(await warehouses('?franchiseId=hq')).includes(a.warehouse.id));
  const bought = async (q: string, user = sa) => { const r = ok(await api('GET', `/api/reports/purchases${q}`, user)); const t = JSON.stringify(r); return [hq, a, b].map(x => t.includes(x.po.poNumber)); };
  assert.deepEqual(await bought('?franchiseId=hq&limit=1000'), [true, false, false]);
  assert.deepEqual(await bought(`?franchiseId=${a.franchise.id}&limit=1000`), [false, true, false]);
  assert.deepEqual(await bought('?franchiseId=all&limit=1000'), [true, true, true]);
  assert.deepEqual(await bought('?franchiseId=all&limit=1000', a.user), [false, true, false]);
  for (const r of ['sales', 'daybook', 'transactions', 'bill-wise-profit', 'all-parties', 'party-profit-loss', 'party-by-item', 'sale-purchase-by-party', 'sale-purchase-by-party-group', 'party-ledger']) {
    for (const f of ['hq', 'all', a.franchise.id]) ok(await api('GET', `/api/reports/${r}?franchiseId=${f}&startDate=2026-01-01&endDate=2030-01-01`, sa));
  }
});
