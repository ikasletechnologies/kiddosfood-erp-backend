// PO payment terms: advance paid at PO creation (partial / 100%), balance
// paid later in installments. The advance is real money (Payment row +
// account debit) created in the same transaction as the PO.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, ensureHq, createUser, tokenFor, startServer, call, createStockedItem, createAccount, balanceOf, auditCount, uid } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';
import { purchaseBusinessDate } from '../../../modules/procurement/purchase-dates';
import { assertAdvanceMatchesTerms, netTermDays, normalizeAdvancePayment, normalizePaymentTerms } from '../../../modules/procurement/po-payment-terms';

requireTestDatabase();

let srv: { base: string; close: () => Promise<void> };
let sa: any, hq: any;

before(async () => {
  hq = await ensureHq();
  sa = await createUser('SUPER_ADMIN', null);
  srv = await startServer();
});
after(async () => { await srv?.close(); });

const newVendor = () => prisma.vendor.create({ data: { name: `Terms Vendor ${uid()}`, contact: '0', status: 'ACTIVE', state: 'Tamil Nadu' } });
// 10 x ₹100, 0% GST -> PO total ₹1000.
async function createPO(vendorId: string, extra: Record<string, unknown>) {
  const item = await createStockedItem({ franchiseId: null, qty: 0, category: 'RAW_MATERIAL' });
  return call(srv.base, 'POST', '/api/purchase-orders', tokenFor(sa), {
    vendorId,
    status: 'APPROVED',
    expectedDeliveryDate: purchaseBusinessDate(),
    items: [{ inventoryItemId: item.id, quantity: 10, price: 100, gstRate: 0, unit: 'PC' }],
    ...extra,
  });
}
const poCount = (vendorId: string) => prisma.procurementOrder.count({ where: { vendorId } });

test('terms helpers', () => {
  assert.equal(normalizePaymentTerms(undefined), 'IMMEDIATE');
  assert.equal(normalizePaymentTerms('advance'), 'ADVANCE_100');
  assert.throws(() => normalizePaymentTerms('NET_999'), /Unknown payment terms/);
  assert.equal(netTermDays('NET_30'), 30);
  assert.equal(netTermDays('IMMEDIATE'), null);
  assert.equal(normalizeAdvancePayment({ amount: 0, accountId: 'x' }), null);
  assert.throws(() => normalizeAdvancePayment({ amount: 10 }), /account/);
  assert.throws(() => normalizeAdvancePayment({ amount: 10, accountId: 'a', paymentMode: 'BITCOIN' }), /Unsupported payment mode/);
  assert.doesNotThrow(() => assertAdvanceMatchesTerms({ terms: 'ADVANCE_PARTIAL', isDraft: true, advance: 0, total: 100 }));
  assert.throws(() => assertAdvanceMatchesTerms({ terms: 'NET_30', isDraft: false, advance: 101, total: 100 }), /cannot exceed/);
});

test('partial advance: part paid now from the chosen account, balance stays payable on the PO', async () => {
  const v = await newVendor();
  const acct = await createAccount(hq.id, 5000, 'BANK');
  const res = await createPO(v.id, {
    paymentTerms: 'ADVANCE_PARTIAL',
    advancePayment: { amount: 300, accountId: acct.id, paymentMode: 'NEFT', reference: 'UTR123' },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const po = res.body;
  assert.equal(po.paymentTerms, 'ADVANCE_PARTIAL');
  assert.equal(po.totalAmount, 1000);
  assert.equal(po.advancePaid, 300);
  assert.equal(po.advanceApplied, 300, 'advance reserved against this PO');
  assert.equal(po.paid, 300);
  assert.equal(po.balance, 700, 'balance paid later');
  assert.equal(await balanceOf(acct.id), 4700, 'money left the bank account');
  const payment = await prisma.payment.findFirstOrThrow({ where: { linkedDocType: 'PO', linkedDocId: po.id, type: 'ADVANCE' } });
  assert.equal(payment.flow, 'OUT');
  assert.equal(payment.paymentMode, 'NEFT');
  assert.equal(payment.transactionRef, 'UTR123');
  assert.equal(await auditCount('PURCHASE_ORDER', 'ADVANCE_RECORDED', po.id), 1);

  // Second installment before delivery.
  const inst = await call(srv.base, 'PATCH', `/api/purchase-orders/${po.id}/advance`, tokenFor(sa), { amount: 200, accountId: acct.id, paymentMode: 'BANK_TRANSFER', reference: 'UTR456' });
  assert.equal(inst.status, 200, JSON.stringify(inst.body));
  assert.equal(inst.body.paid, 500);
  assert.equal(inst.body.balance, 500);
  assert.equal(await balanceOf(acct.id), 4500);
  assert.ok(await prisma.payment.findFirst({ where: { linkedDocId: po.id, transactionRef: 'UTR456' } }));
});

test('partial advance must be > 0 and < total; 100% advance must equal the total', async () => {
  const v = await newVendor();
  const acct = await createAccount(hq.id, 5000, 'CASH');
  const pay = (amount: number) => ({ amount, accountId: acct.id, paymentMode: 'CASH' });

  assert.equal((await createPO(v.id, { paymentTerms: 'ADVANCE_PARTIAL' })).status, 400, 'partial without advance');
  assert.equal((await createPO(v.id, { paymentTerms: 'ADVANCE_PARTIAL', advancePayment: pay(1000) })).status, 400, 'partial = total');
  assert.equal((await createPO(v.id, { paymentTerms: 'ADVANCE_100', advancePayment: pay(999) })).status, 400, '100% short');
  assert.equal((await createPO(v.id, { paymentTerms: 'NET_30', advancePayment: pay(1500) })).status, 400, 'more than total');
  assert.equal(await poCount(v.id), 0, 'nothing created');
  assert.equal(await balanceOf(acct.id), 5000, 'no money moved');

  const full = await createPO(v.id, { paymentTerms: 'ADVANCE_100', advancePayment: pay(1000) });
  assert.equal(full.status, 201, JSON.stringify(full.body));
  assert.equal(full.body.balance, 0);
  assert.equal(await balanceOf(acct.id), 4000);
});

test('insufficient funds or wrong mode for the account: no PO, no money moved', async () => {
  const v = await newVendor();
  const poor = await createAccount(hq.id, 100, 'CASH');
  const r1 = await createPO(v.id, { paymentTerms: 'ADVANCE_PARTIAL', advancePayment: { amount: 300, accountId: poor.id, paymentMode: 'CASH' } });
  assert.equal(r1.status, 400);
  assert.match(r1.body.error, /Insufficient balance/);
  const r2 = await createPO(v.id, { paymentTerms: 'ADVANCE_PARTIAL', advancePayment: { amount: 50, accountId: poor.id, paymentMode: 'NEFT' } });
  assert.equal(r2.status, 400, 'cash account cannot pay by NEFT');
  assert.equal(await poCount(v.id), 0);
  assert.equal(await balanceOf(poor.id), 100);
});

test('drafts may keep advance terms without paying; unknown terms are rejected', async () => {
  const v = await newVendor();
  const draft = await createPO(v.id, { status: 'DRAFT', paymentTerms: 'ADVANCE_PARTIAL' });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  assert.equal(draft.body.paid, 0);
  assert.equal((await createPO(v.id, { paymentTerms: 'SOMEDAY' })).status, 400);
  const net = await createPO(v.id, { paymentTerms: 'NET_15' });
  assert.equal(net.status, 201);
  assert.equal(net.body.balance, 1000, 'net terms: nothing paid up front');
});
