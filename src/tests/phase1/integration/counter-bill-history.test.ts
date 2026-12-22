// Bill History asks for ?counter=true: Counter Billing's own bills only, with
// receipts that covered several bills counted.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, createFranchise, createUser, createAccount, tokenFor, startServer, call, uid } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';

requireTestDatabase();

let srv: { base: string; close: () => Promise<void> };
let A: any, B: any, faA: any;

const bill = (franchiseId: string, description: string | null) => prisma.order.create({
  data: {
    invoiceNum: `INV-${uid()}`, franchiseId, partyType: 'CUSTOMER', customerName: 'Ravi', orderType: 'TAX_INVOICE',
    subTotal: 500, taxAmount: 0, totalAmount: 500, paymentStatus: 'PARTIAL',
    invoice: { create: { totalAmount: 500, taxAmount: 0, finalAmount: 500, status: 'PENDING', description } },
  } as any,
  include: { invoice: true },
});

before(async () => {
  A = await createFranchise('AA'); B = await createFranchise('BB');
  faA = await createUser('FRANCHISE_ADMIN', A.id);
  srv = await startServer();
});
after(async () => { await srv.close(); await prisma.$disconnect(); });

test('counter=true lists only counter bills of the own branch; without it nothing changes', async () => {
  const paid: any = await bill(A.id, 'POS Counter Billing Sale');
  const credit: any = await bill(A.id, 'POS Counter Billing Sale (Credit)');
  const sale: any = await bill(A.id, 'Generated from Proforma Invoice PI-1');
  const plain: any = await bill(A.id, null);
  await bill(B.id, 'POS Counter Billing Sale');
  const acc = await createAccount(A.id, 0);
  await prisma.payment.create({ data: {
    paymentNumber: `PAY-${uid()}`, paidAmount: 150, status: 'PAID', flow: 'IN', accountId: acc.id,
    allocations: { create: { invoiceId: credit.invoice.id, amount: 150 } },
  } as any });

  const get = (q: string) => call(srv.base, 'GET', `/api/orders${q}`, tokenFor(faA));
  const ids = (r: any) => r.body.map((o: any) => o.id).sort();
  const counter = await get('?counter=true');
  assert.equal(counter.status, 200, JSON.stringify(counter.body));
  assert.deepEqual(ids(counter), [paid.id, credit.id].sort());
  assert.equal(counter.body.find((o: any) => o.id === credit.id).invoice.allocations[0].amount, 150);
  assert.deepEqual(ids(await get(`?counter=true&search=${credit.invoiceNum}`)), [credit.id]);
  assert.deepEqual(ids(await get('')), [paid.id, credit.id, sale.id, plain.id].sort());
});

// Counter Billing saves through this route; it had no party check.
test('a branch cannot bill another branch\'s customer or dealer at the counter', async () => {
  const theirs = await prisma.customer.create({ data: { name: 'B customer', franchiseId: B.id } });
  const mine = await prisma.customer.create({ data: { name: 'A customer', franchiseId: A.id } });
  const dealer = await prisma.dealer.create({ data: { name: 'B dealer', franchiseId: B.id } as any });
  const before = await prisma.order.count();
  const pay = (body: any) => call(srv.base, 'POST', '/api/orders/checkout', tokenFor(faA), { items: [], paymentMode: 'CASH', paidAmount: 0, ...body });
  assert.equal((await pay({ partyType: 'CUSTOMER', customerId: theirs.id })).status, 403);
  assert.equal((await pay({ partyType: 'DEALER', partyId: dealer.id })).status, 403);
  assert.equal(await prisma.order.count(), before);
  // Its own customer and a walk-in are not stopped by the check.
  assert.notEqual((await pay({ partyType: 'CUSTOMER', customerId: mine.id })).status, 403);
  assert.notEqual((await pay({ partyType: 'CUSTOMER' })).status, 403);
});
