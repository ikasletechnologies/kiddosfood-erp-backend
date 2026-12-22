// Bank transfers, typed invoice numbers, and reports that must agree with what
// the branch's accounts really hold.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, ensureHq, createFranchise, createUser, createAccount, balanceOf, tokenFor, startServer, call, uid } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';
import { DashboardCollectionsService } from '../../../modules/dashboard/dashboard.collections';

requireTestDatabase();

let srv: { base: string; close: () => Promise<void> };
let A: any, faA: any, cash: any, bank: any, c: any, product: any;

before(async () => {
  await ensureHq();
  A = await createFranchise('M');
  faA = await createUser('FRANCHISE_ADMIN', A.id);
  cash = await createAccount(A.id, 1000);
  bank = await createAccount(A.id, 500, 'BANK');
  c = await prisma.customer.create({ data: { name: `Cust ${uid()}`, state: 'Tamil Nadu', phone: `9${Math.floor(1e8 + Math.random() * 9e8)}`, franchiseId: A.id } });
  product = await prisma.product.create({ data: { name: `Pack ${uid()}`, sku: `FG-${uid().toUpperCase()}`, basePrice: 100, taxPercent: 5, productType: 'FINISHED_GOOD', category: 'FINISHED_GOOD' } });
  await prisma.inventoryItem.create({ data: { name: product.name, sku: product.sku, category: 'FINISHED_GOOD', currentStock: 0, unit: 'PC', customerPrice: 100, gstRate: 5, franchiseId: A.id } });
  srv = await startServer();
});
after(async () => { await srv?.close(); });

const api = (method: string, path: string, body?: any) => call(srv.base, method, path, tokenFor(faA), body);
const ok = (res: any, status = 200) => { assert.equal(res.status, status, JSON.stringify(res.body)); return res.body; };
const bill = (extra: any = {}) => api('POST', '/api/sales/invoices', { franchiseId: A.id, partyType: 'CUSTOMER', customerId: c.id, partyId: c.id, pendingAllocationConfirmed: true, items: [{ productId: product.id, productName: product.name, quantity: 2, unit: 'PC', rate: 100, price: 100, taxPercent: 5 }], ...extra });

test('a typed invoice number is kept, and cannot be used twice', async () => {
  const invoiceNum = `MY-${uid()}`;
  const inv = ok(await bill({ invoiceNum }), 201);
  assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: inv.orderId } })).invoiceNum, invoiceNum);
  const again = await bill({ invoiceNum });
  assert.equal(again.status, 409, JSON.stringify(again.body));
  assert.match(String(again.body.error), /already used/);
  ok(await api('POST', '/api/accounting/payments', { flow: 'IN', method: 'CASH', sourceAccount: cash.id, entityType: 'CUSTOMER', entityId: c.id, invoiceId: inv.id, amount: 150 }), 201);
});

test('money moves between cash and bank both ways', async () => {
  const move = (from: any, to: any, amount: number) => api('POST', '/api/accounting/transfers', { fromAccountId: from.id, toAccountId: to.id, amount });
  for (const res of [await move(cash, bank, 300), await move(bank, cash, 50)]) assert.ok(res.status < 300, JSON.stringify(res.body));
  assert.deepEqual([await balanceOf(cash.id), await balanceOf(bank.id)], [900, 750]);
});

test('Day Book and Bank Statement close on the real account balances', async () => {
  // The branch pays HQ 200 from its bank; a return credit of 60 moves no money;
  // another owner's payment without an account is not the branch's business.
  await prisma.account.update({ where: { id: bank.id }, data: { balance: { decrement: 200 } } });
  const row = { paymentMode: 'CASH' as const, status: 'SUCCESS' };
  const order = await prisma.order.findFirstOrThrow({ where: { franchiseId: A.id } });
  await prisma.payment.create({ data: { ...row, paidAmount: 200, flow: 'OUT', accountId: bank.id, sourceModule: 'FRANCHISE', entityType: 'FRANCHISE', entityId: A.id } });
  await prisma.payment.create({ data: { ...row, paidAmount: 10, flow: 'IN', orderId: order.id, sourceModule: 'POS' } });
  const foreign = await prisma.payment.create({ data: { ...row, status: 'PAID', paidAmount: 777, flow: 'OUT', entityType: 'VENDOR', entityId: uid() } });

  const book = ok(await api('GET', '/api/reports/daybook'));
  assert.deepEqual([book.openingBalance, book.totalMoneyIn, book.totalMoneyOut, book.closingBalance], [1500, 150 + 300 + 50, 300 + 50 + 200, 1450]);
  assert.ok(!book.data.some((r: any) => r.id === foreign.id));
  const all = ok(await api('GET', '/api/reports/transactions'));
  assert.ok(!all.data.some((r: any) => r.id === foreign.id));

  const statement = ok(await api('GET', '/api/reports/bank-statement'));
  assert.deepEqual([statement.openingBalance, statement.totalDeposits, statement.totalWithdrawals, statement.closingBalance], [500, 300, 250, 550]);

  const tomorrow = new Date(Date.now() + 864e5).toISOString().slice(0, 10);
  assert.equal(ok(await api('GET', `/api/reports/daybook?startDate=${tomorrow}&endDate=${tomorrow}`)).openingBalance, 1450);
});

test('the dashboard shows what is really due and really received', async () => {
  // One bill of 210: 150 received and 10 credited by the tests above.
  const stats = await DashboardCollectionsService.getCollectionsStats(A.id);
  assert.deepEqual([stats.pendingCollections, stats.todayCollection], [50, 150]);
});
