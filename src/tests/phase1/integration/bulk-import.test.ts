// Excel import of sale invoices and recipes: the check saves nothing, the import
// follows the normal rules, and a second upload of the same file adds nothing.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, ensureHq, createUser, createFranchise, createAccount, tokenFor, startServer, call, uid } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';

requireTestDatabase();
console.log = () => {};

let srv: { base: string; close: () => Promise<void> };
let hq: any, admin: any, sku: string, customer: any;
const phone = () => `9${Math.floor(1e8 + Math.random() * 9e8)}`;
const day = (back: number) => new Date(Date.now() + 330 * 60_000 - back * 86_400_000).toISOString().slice(0, 10);

before(async () => {
  hq = await ensureHq();
  admin = await createUser('SUPER_ADMIN', null);
  sku = `FG-${uid().toUpperCase()}-500G`;
  await prisma.product.create({ data: { name: sku, sku, basePrice: 100, taxPercent: 5, productType: 'FINISHED_GOOD', category: 'FINISHED_GOOD' } });
  await prisma.inventoryItem.create({ data: { name: sku, sku, category: 'FINISHED_GOOD', currentStock: 0, unit: 'PC', customerPrice: 100, dealerPrice: 80, basePrice: 100, gstRate: 5, hsnCode: '1905', costPrice: 40, franchiseId: null } });
  customer = await prisma.customer.create({ data: { name: `Ravi ${uid()}`, phone: phone(), franchiseId: hq.id, state: 'Tamil Nadu' } });
  await createAccount(hq.id, 0, 'CASH');
  srv = await startServer();
});
after(async () => { await srv?.close(); });

const send = async (what: string, rows: any[], dryRun?: boolean, user: any = admin) => call(srv.base, 'POST', `/api/bulk-import/${what}`, tokenFor(user), { rows: rows.map((r, i) => ({ row: i + 2, ...r })), dryRun });
const counts = async () => Promise.all([prisma.order.count(), prisma.invoice.count(), prisma.payment.count(), prisma.customerLedger.count(), prisma.recipe.count(), prisma.recipeCategory.count(), prisma.numberSequence.findMany({ orderBy: { key: 'asc' } })]);
// Another test file may have left HQ a cash account of its own, so all of them are counted.
const hqCash = async () => (await prisma.account.aggregate({ where: { type: 'CASH', OR: [{ franchiseId: hq.id }, { franchiseId: null }] }, _sum: { balance: true } }))._sum.balance ?? 0;

test('invoices: check, import, dates, money, and a repeated upload', async () => {
  const ref = `OLD-${uid()}`, when = day(5);
  const rows = [
    { invoiceNo: ref, invoiceDate: when, partyName: customer.name, phone: customer.phone, sku, quantity: '2', price: '100', receivedAmount: '150', deliveryCharge: '10' },
    { invoiceNo: ref, sku: sku.toLowerCase(), quantity: 1 },
  ];
  const before = await counts(), cashBefore = await hqCash();
  // Leaving dryRun out only checks.
  for (const dryRun of [true, undefined]) {
    const checked = await send('sales-invoices', rows, dryRun);
    assert.equal(checked.status, 200, JSON.stringify(checked.body));
    assert.deepEqual([checked.body.results.length, checked.body.results[0].status, checked.body.results[0].total], [1, 'ready', 325], JSON.stringify(checked.body));
  }
  assert.deepEqual(await counts(), before);
  assert.equal(await hqCash(), cashBefore);

  const done = (await send('sales-invoices', rows, false)).body.results[0];
  assert.equal(done.status, 'created', JSON.stringify(done));
  const order = await prisma.order.findUniqueOrThrow({ where: { invoiceNum: ref }, include: { invoice: true, payments: true, orderItems: true } });
  const sameDay = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
  assert.deepEqual([order.totalAmount, order.paymentStatus, order.orderItems.length, order.inventory_deducted], [325, 'PARTIAL', 2, false]);
  assert.deepEqual([sameDay(order.createdAt), sameDay(order.invoice!.createdAt), sameDay(order.payments[0].createdAt)], [when, when, when]);
  const ledger = await prisma.customerLedger.findMany({ where: { customerId: customer.id } });
  assert.deepEqual(ledger.map(l => [l.type, l.amount, sameDay(l.createdAt)]).sort(), [['CREDIT', 150, when], ['DEBIT', 325, when]]);
  // An imported number leaves no gap in the ERP's own series.
  const series = (s: any[]) => s.filter(x => x.key.startsWith('INV_')).map(x => [x.key, x.value]);
  assert.deepEqual(series((await counts())[6]), series(before[6]));
  const invoices = await prisma.invoice.count();
  assert.equal((await send('sales-invoices', rows, false)).body.results[0].status, 'duplicate');
  assert.equal(await prisma.invoice.count(), invoices);
  assert.equal(await hqCash(), cashBefore + 150);
});

test('invoices: every mistake is named and does not stop the good ones', async () => {
  const p = { partyName: customer.name, sku, quantity: 1 };
  const bad: [any, RegExp][] = [
    [{ ...p, partyName: 'Nobody' }, /No customer named/],
    [{ ...p, phone: '9000000000' }, /No customer with phone/],
    [{ ...p, partyName: 'Other', phone: customer.phone }, /belongs to/],
    [{ ...p, sku: 'NOPE' }, /no finished good with SKU/],
    [{ ...p, quantity: 'two' }, /not a valid number/],
    [{ ...p, quantity: 0 }, /more than 0/],
    [{ ...p, price: 90 }, /₹90 in the file but ₹100/],
    [{ ...p, invoiceDate: '2026-02-31' }, /not a valid date/],
    [{ ...p, invoiceDate: day(-2) }, /future/],
    [{ ...p, invoiceDate: day(60) }, /31 days/],
    [{ ...p, receivedAmount: 9999 }, /Received amount must be/],
    [{ ...p, paymentType: 'Credit', receivedAmount: 5 }, /Credit invoice/],
    [{ ...p, placeOfSupply: 'Atlantis' }, /not a state/],
  ];
  const rows = [...bad.map(([r], i) => ({ invoiceNo: `BAD-${i}`, ...r })), { invoiceNo: `INV-2099-0001`, ...p }, { invoiceNo: `GOOD-${uid()}`, ...p }];
  const { results } = (await send('sales-invoices', rows, false)).body;
  bad.forEach(([, why], i) => { assert.equal(results[i].status, 'invalid'); assert.match(results[i].message, why); });
  assert.match(results[bad.length].message, /own numbering/);
  assert.equal(results[bad.length + 1].status, 'created', JSON.stringify(results[bad.length + 1]));
  assert.equal(await prisma.order.count({ where: { invoiceNum: { startsWith: 'BAD-' } } }), 0);
});

test('recipes: check, import with formulation, repeated upload and mistakes', async () => {
  const salt = `Salt ${uid()}`, dal = `Dal ${uid()}`, rcode = `RM-${uid()}`;
  await prisma.inventoryItem.create({ data: { name: salt, sku: `RM-${uid()}`, category: 'RAW_MATERIAL', currentStock: 0, unit: 'KG', franchiseId: null } });
  await prisma.inventoryItem.create({ data: { name: dal, sku: rcode, category: 'RAW_MATERIAL', currentStock: 0, unit: 'KG', franchiseId: null } });
  const recipeName = `Podi ${uid()}`, category = `Cat ${uid()}`;
  const rows = [
    { recipeName, category, yieldQty: 1, yieldUnit: 'kg', ingredient: rcode, quantity: 600, unit: 'gm', instructions: 'Grind' },
    { recipeName, ingredient: salt.toUpperCase(), quantity: '0.4', unit: 'KG' },
  ];
  const before = await counts();
  assert.equal((await send('recipes', rows, true)).body.results[0].status, 'ready');
  assert.deepEqual(await counts(), before);
  const done = (await send('recipes', rows, false)).body.results[0];
  assert.equal(done.status, 'created', JSON.stringify(done));
  const saved = await prisma.recipe.findFirstOrThrow({ where: { name: recipeName }, include: { recipeItems: true, formulations: { include: { items: { orderBy: { sortOrder: 'asc' } } } } } });
  assert.deepEqual([saved.category, saved.yieldQty, saved.yieldUnit, saved.recipeItems.length], [category, 1, 'KG', 2]);
  assert.deepEqual(saved.formulations[0].items.map(i => [i.quantity, i.unit]), [[600, 'G'], [0.4, 'KG']]);
  assert.equal((await send('recipes', rows, false)).body.results[0].status, 'duplicate');

  const line = { category, yieldQty: 1, yieldUnit: 'KG', ingredient: salt, quantity: 1, unit: 'KG' };
  const bad: [any, RegExp][] = [
    [{ ...line, ingredient: 'Unobtainium' }, /was not found/], [{ ...line, unit: 'PCS' }, /cannot be converted/],
    [{ ...line, unit: 'cup' }, /must be one of/], [{ ...line, yieldQty: '' }, /Yield Qty must be more than 0/], [{ ...line, category: '' }, /Category is missing/],
  ];
  const { results } = (await send('recipes', bad.map(([r], i) => ({ recipeName: `Bad ${i} ${uid()}`, ...r })), false)).body;
  bad.forEach(([, why], i) => assert.match(results[i].message, why));
  const twice = (await send('recipes', [{ recipeName: 'Twice', ...line }, { recipeName: 'Twice', ...line }], true)).body.results[0];
  assert.match(twice.message, /already on row 2/);
});

test('only HQ imports, and the invoice screen cannot set the saved moment or dry-run', async () => {
  const branch = await createFranchise('B');
  const branchAdmin = await createUser('FRANCHISE_ADMIN', branch.id);
  for (const what of ['sales-invoices', 'recipes']) assert.equal((await send(what, [{ a: 1 }], true, branchAdmin)).status, 403);
  assert.equal((await send('recipes', [], true)).status, 400);
  const product = await prisma.product.findFirstOrThrow({ where: { sku } });
  const res = await call(srv.base, 'POST', '/api/sales/invoices', tokenFor(admin), { franchiseId: hq.id, partyType: 'CUSTOMER', partyId: customer.id, customerId: customer.id, pendingAllocationConfirmed: true, items: [{ productId: product.id, quantity: 1, unit: 'PC' }], dryRun: true, invoicedAt: '2020-01-01' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const saved = await prisma.invoice.findUniqueOrThrow({ where: { id: res.body.id } });
  assert.ok(Date.now() - saved.createdAt.getTime() < 60_000);
});
