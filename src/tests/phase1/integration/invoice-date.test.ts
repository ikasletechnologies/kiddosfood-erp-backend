// The Invoice Date chosen on the sale invoice screen is the date the bill is saved with.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, ensureHq, createUser, createFranchise, createAccount, tokenFor, startServer, call, uid } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';

requireTestDatabase();
console.log = () => {};

let srv: { base: string; close: () => Promise<void> };
let hq: any, admin: any, product: any;
const indiaDay = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
const day = (back: number) => indiaDay(new Date(Date.now() - back * 86_400_000));
const customerOf = (franchiseId: string) => prisma.customer.create({ data: { name: `C ${uid()}`, state: 'Tamil Nadu', phone: `9${Math.floor(1e8 + Math.random() * 9e8)}`, franchiseId } });

before(async () => {
  hq = await ensureHq();
  admin = await createUser('SUPER_ADMIN', null);
  const sku = `FG-${uid().toUpperCase()}`;
  product = await prisma.product.create({ data: { name: sku, sku, basePrice: 100, taxPercent: 5, productType: 'FINISHED_GOOD', category: 'FINISHED_GOOD' } });
  await prisma.inventoryItem.create({ data: { name: sku, sku, category: 'FINISHED_GOOD', currentStock: 0, unit: 'PC', customerPrice: 100, basePrice: 100, gstRate: 5, hsnCode: '1905', costPrice: 40, franchiseId: null } });
  await createAccount(hq.id, 0, 'CASH');
  srv = await startServer();
});
after(async () => { await srv?.close(); });

const save = (user: any, franchiseId: string, customer: any, extra: any) => call(srv.base, 'POST', '/api/sales/invoices', tokenFor(user), {
  franchiseId, partyType: 'CUSTOMER', partyId: customer.id, customerId: customer.id, paymentType: 'CASH', paymentMode: 'CASH', pendingAllocationConfirmed: true,
  items: [{ productId: product.id, productName: product.name, quantity: 2, unit: 'PC' }], ...extra,
});

test('a past date is on the bill, the receipt and the ledger; the oldest allowed day works', async () => {
  const customer = await customerOf(hq.id);
  for (const back of [1, 31]) {
    const res = await save(admin, hq.id, customer, { invoiceDate: day(back), receivedAmount: 210 });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const order = await prisma.order.findUniqueOrThrow({ where: { id: res.body.orderId }, include: { invoice: true, payments: true } });
    const ledger = await prisma.customerLedger.findMany({ where: { customerId: customer.id, referenceId: order.id } });
    assert.ok(ledger.length);
    assert.deepEqual([...new Set([order.createdAt, order.invoice!.createdAt, order.payments[0].createdAt, ...ledger.map(l => l.createdAt)].map(indiaDay))], [day(back)]);
    assert.ok(order.invoiceNum!.startsWith(`INV-${day(back).slice(0, 4)}-`), order.invoiceNum!);
    assert.equal(await prisma.auditLog.count({ where: { action: 'INVOICE_BACKDATED', recordId: order.invoice!.id } }), 1);
  }
});

test('today or no date is saved now; future, too old and impossible dates are refused', async () => {
  const customer = await customerOf(hq.id);
  for (const invoiceDate of [day(0), '', undefined]) {
    const res = await save(admin, hq.id, customer, { invoiceDate });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.ok(Math.abs(Date.now() - new Date(res.body.createdAt).getTime()) < 60_000);
  }
  const before = await prisma.order.count();
  for (const [invoiceDate, why] of [[day(-1), /future/], [day(33), /31 days/], ['2026-02-31', /not a valid date/]] as const) {
    const res = await save(admin, hq.id, customer, { invoiceDate });
    assert.equal(res.status, 400);
    assert.match(res.body.error, why);
  }
  assert.equal(await prisma.order.count(), before);
});

test('a branch cannot backdate its bill', async () => {
  const branch = await createFranchise('B');
  const user = await createUser('FRANCHISE_ADMIN', branch.id);
  await prisma.inventoryItem.create({ data: { name: product.name, sku: product.sku, category: 'FINISHED_GOOD', currentStock: 0, unit: 'PC', customerPrice: 100, basePrice: 100, gstRate: 5, hsnCode: '1905', costPrice: 40, franchiseId: branch.id } });
  const res = await save(user, branch.id, await customerOf(branch.id), { invoiceDate: day(5) });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.ok(Math.abs(Date.now() - new Date(res.body.createdAt).getTime()) < 60_000);
});
