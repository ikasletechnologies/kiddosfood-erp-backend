// Cash received while saving a sale invoice is posted with the invoice.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, ensureHq, createUser, tokenFor, startServer, call, uid } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';

requireTestDatabase();
console.log = () => {};

let srv: { base: string; close: () => Promise<void> };
let hq: any, admin: any, product: any, customer: any;

before(async () => {
  hq = await ensureHq();
  admin = await createUser('SUPER_ADMIN', null);
  const sku = `FG-${uid().toUpperCase()}`;
  product = await prisma.product.create({ data: { name: sku, sku, basePrice: 100, taxPercent: 5, productType: 'FINISHED_GOOD', category: 'FINISHED_GOOD' } });
  await prisma.inventoryItem.create({ data: { name: sku, sku, category: 'FINISHED_GOOD', currentStock: 0, unit: 'PC', customerPrice: 100, basePrice: 100, gstRate: 5, hsnCode: '1905', costPrice: 40, franchiseId: null } });
  customer = await prisma.customer.create({ data: { name: `C ${uid()}`, state: 'Tamil Nadu', phone: `9${Math.floor(1e8 + Math.random() * 9e8)}`, franchiseId: hq.id } });
  srv = await startServer();
});
after(async () => { await srv?.close(); });

const save = (extra: any) => call(srv.base, 'POST', '/api/sales/invoices', tokenFor(admin), {
  franchiseId: hq.id, partyType: 'CUSTOMER', partyId: customer.id, customerId: customer.id, paymentType: 'CASH', paymentMode: 'CASH', pendingAllocationConfirmed: true,
  items: [{ productId: product.id, productName: product.name, quantity: 2, unit: 'PC', price: 100, taxPercent: 5 }], ...extra,
});

test('full, part and no cash set the status and the cash balance; too much is refused', async () => {
  // HQ's cash account without a franchise id must be found too.
  await prisma.account.updateMany({ where: { type: 'CASH', franchiseId: hq.id }, data: { status: 'INACTIVE' } });
  await prisma.account.updateMany({ where: { type: 'CASH', franchiseId: null }, data: { status: 'INACTIVE' } });
  const cash = await prisma.account.create({ data: { name: `HQ Cash ${uid()}`, type: 'CASH', balance: 0, franchiseId: null } });
  for (const [receivedAmount, status, balance] of [[210, 'PAID', 210], [150, 'PARTIAL', 360], [0, 'UNPAID', 360]] as const) {
    const res = await save({ receivedAmount });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const order = await prisma.order.findUniqueOrThrow({ where: { id: res.body.orderId }, include: { payments: true } });
    assert.equal(order.totalAmount, 210);
    assert.equal(order.paymentStatus, status);
    assert.equal(order.payments.reduce((s, p) => s + p.paidAmount, 0), receivedAmount);
    assert.equal((await prisma.account.findUniqueOrThrow({ where: { id: cash.id } })).balance, balance);
  }
  const before = await prisma.order.count();
  for (const receivedAmount of [211, -1]) assert.equal((await save({ receivedAmount })).status, 400);
  assert.equal(await prisma.order.count(), before);
});
