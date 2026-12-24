import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import prisma from '../../../lib/prisma';
import { balanceOf, call, createFranchise, createStockedItem, createUser, ensureHq, requireTestDatabase, startServer, tokenFor, uid } from '../helpers/fixtures';
import { useGateway, RzpPayment } from '../../../modules/razorpay/razorpay.client';
import { OnlinePaymentService } from '../../../modules/razorpay/online-payment.service';
import { operationAccount } from '../../../modules/finance/operation-accounts';
import { FinanceService } from '../../../modules/finance/finance.service';

import { closeOldAccounts } from '../../../scripts/close-old-accounts';

requireTestDatabase();
const SECRET = 'test-secret', HOOK = 'test-hook';
const payments = new Map<string, RzpPayment>();
const links = new Map<string, { status: string; amount: number; payments: Array<{ payment_id: string; status: string }> }>();
let refunds = 0;
const sign = (secret: string, text: string) => crypto.createHmac('sha256', secret).update(text).digest('hex');
/** The customer pays on Razorpay's own screen. */
const pay = (orderId: string | null, amount: number, status = 'captured') => {
  const p: RzpPayment = { id: `pay_${uid()}`, order_id: orderId, status, amount, currency: 'INR', fee: 0 };
  payments.set(p.id, p);
  return p;
};

let server: Awaited<ReturnType<typeof startServer>>, hq: any, branch: any, hqToken: string, branchToken: string, online: any;
before(async () => {
  Object.assign(process.env, { RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: SECRET, RAZORPAY_WEBHOOK_SECRET: HOOK });
  useGateway({
    createOrder: async () => ({ id: `order_${uid()}` }),
    orderPayments: async id => [...payments.values()].filter(p => p.order_id === id),
    payment: async id => payments.get(id)!,
    capture: async id => { const p = payments.get(id)!; p.status = 'captured'; return p; },
    refund: async (id, amount) => { refunds++; payments.get(id)!.amount_refunded = amount; return { id: `rfnd_${uid()}` }; },
    createLink: async i => { const id = `plink_${uid()}`; links.set(id, { status: 'created', amount: i.amount, payments: [] }); return { id, short_url: `https://rzp.io/${id}` }; },
    link: async id => links.get(id)!,
    cancelLink: async () => {},
  });
  hq = await ensureHq();
  branch = await createFranchise('Pay branch');
  hqToken = tokenFor(await createUser('SUPER_ADMIN', null));
  branchToken = tokenFor(await createUser('FRANCHISE_ADMIN', branch.id));
  // Other test files switch HQ's cash accounts off.
  await prisma.account.updateMany({ where: { accountCode: { startsWith: 'OP-' } }, data: { status: 'ACTIVE' } });
  online = await operationAccount('ONLINE');
  server = await startServer();
});
after(async () => { useGateway(null); await server.close(); });

const start = (token: string, body: any) => call(server.base, 'POST', '/api/online-payments', token, body);
const confirm = (token: string, p: any, paid: RzpPayment, signature = sign(SECRET, `${p.razorpayOrderId}|${paid.id}`)) =>
  call(server.base, 'POST', `/api/online-payments/${p.id}/confirm`, token, { razorpayPaymentId: paid.id, razorpaySignature: signature });
const hook = async (event: any, signature?: string) => {
  const raw = JSON.stringify(event);
  return (await fetch(`${server.base}/api/razorpay/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-razorpay-signature': signature ?? sign(HOOK, raw) }, body: raw })).status;
};
async function product(qty = 10) {
  const item = await createStockedItem({ franchiseId: null, qty, category: 'FINISHED_GOOD', franchisePrice: 50 });
  await prisma.inventoryItem.update({ where: { id: item.id }, data: { customerPrice: 100, gstRate: 5 } });
  const p = await prisma.product.create({ data: { name: item.name, sku: item.sku, basePrice: 100, taxPercent: 5, productType: 'FINISHED_GOOD', category: 'FINISHED_GOOD' } });
  return { item, id: p.id, name: p.name };
}
const orderBody = (id: string) => ({ purpose: 'FRANCHISE_ORDER', order: { franchiseId: 'someone-else', orderType: 'REQUEST', items: [{ productId: id, quantity: 2 }] } });

test('accounts: HQ has Cash and Online, a branch has Cash, and no more can be added', async () => {
  const kinds = async (token: string) => (await call(server.base, 'GET', '/api/accounts', token)).body.map((a: any) => a.operation).filter(Boolean).sort();
  assert.deepEqual(await kinds(hqToken), ['CASH', 'ONLINE']);
  assert.deepEqual(await kinds(branchToken), ['CASH']);
  await kinds(branchToken);
  assert.equal(await prisma.account.count({ where: { franchiseId: branch.id } }), 1);
  assert.equal((await call(server.base, 'POST', '/api/accounts', hqToken, { name: 'SBI', type: 'BANK' })).status, 410);
  assert.equal((await call(server.base, 'DELETE', `/api/accounts/${online.id}`, hqToken)).status, 400);
});

test('pay and place order: nothing exists until the payment is verified, then one paid order', async () => {
  const p = await product();
  const orders = () => prisma.franchiseOrder.findMany({ where: { franchiseId: branch.id } });
  const before = await balanceOf(online.id);
  const { status, body } = await start(branchToken, orderBody(p.id));
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.amount, 100); // the server's price
  assert.equal((await orders()).length, 0);
  const paid = pay(body.razorpayOrderId, 10000);
  assert.equal((await confirm(branchToken, body, paid, 'forged')).status, 400);
  assert.equal((await orders()).length, 0);
  // The browser and Razorpay's message arrive together, and the message is sent twice.
  const event = { event: 'payment.captured', payload: { payment: { entity: paid } } };
  const [answer] = await Promise.all([confirm(branchToken, body, paid), hook(event), hook(event)]);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const [order, ...more] = await orders();
  assert.equal(more.length, 0);
  assert.equal(order.paymentStatus, 'PAID');
  assert.equal(await balanceOf(online.id), before + 100);
  assert.equal(await prisma.payment.count({ where: { idempotencyKey: `rzp:${body.id}` } }), 1);
  assert.equal((await prisma.franchise.findUniqueOrThrow({ where: { id: branch.id } })).outstandingAmount, 0);
  const listed = (await call(server.base, 'GET', '/api/franchise-orders', branchToken)).body.find((o: any) => o.id === order.id);
  assert.deepEqual([listed.hqReceived, listed.balanceDue], [true, 0]);
});

test('a bad webhook signature or an unknown payment changes nothing', async () => {
  const other = { event: 'payment.captured', payload: { payment: { entity: { id: 'pay_web', order_id: 'order_website' } } } };
  assert.equal(await hook(other, 'nope'), 400);
  assert.equal(await hook(other), 200);
});

test('a wrong amount or another order\'s payment is refused', async () => {
  const p = await product();
  const { body } = await start(branchToken, orderBody(p.id));
  assert.equal((await confirm(branchToken, body, pay(body.razorpayOrderId, 100))).status, 409);
  assert.equal((await confirm(branchToken, body, pay('order_other', 10000))).status, 400);
  assert.equal((await prisma.onlinePayment.findUniqueOrThrow({ where: { id: body.id } })).status, 'CREATED');
});

test('browser closed after paying: asking Razorpay finds it, and an authorized payment is captured', async () => {
  const p = await product();
  const { body } = await start(branchToken, orderBody(p.id));
  assert.equal((await call(server.base, 'POST', `/api/online-payments/${body.id}/refresh`, branchToken)).body.status, 'CREATED');
  const paid = pay(body.razorpayOrderId, 10000, 'authorized');
  assert.equal((await call(server.base, 'POST', `/api/online-payments/${body.id}/refresh`, branchToken)).body.status, 'POSTED');
  assert.equal(payments.get(paid.id)!.status, 'captured');
});

test('credit order paid later online; a second payment for it is kept for refund, not lost', async () => {
  const p = await product();
  const placed = (await call(server.base, 'POST', '/api/franchise-orders', branchToken, { items: [{ productId: p.id, quantity: 2 }], orderType: 'REQUEST' })).body;
  const one = (await start(branchToken, { purpose: 'FRANCHISE_DUE', orderId: placed.id })).body;
  const two = (await start(branchToken, { purpose: 'FRANCHISE_DUE', orderId: placed.id })).body;
  assert.equal((await confirm(branchToken, one, pay(one.razorpayOrderId, 10000))).body.status, 'POSTED');
  const extra = (await confirm(branchToken, two, pay(two.razorpayOrderId, 10000))).body;
  assert.equal(extra.status, 'PAID');
  assert.match(extra.problem, /Only ₹0 is due/);
  const before = await balanceOf(online.id);
  assert.equal((await call(server.base, 'POST', `/api/online-payments/${two.id}/refund`, branchToken)).status, 403);
  assert.equal((await call(server.base, 'POST', `/api/online-payments/${two.id}/refund`, hqToken)).body.status, 'REFUNDED');
  assert.equal(await balanceOf(online.id), before);

  // A booked payment is refunded through Razorpay, never just cancelled.
  const booked = await prisma.payment.findUniqueOrThrow({ where: { idempotencyKey: `rzp:${one.id}` } });
  await assert.rejects(FinanceService.cancelPayment(booked.id, null), /Refund it/);
  const count = refunds;
  await call(server.base, 'POST', `/api/online-payments/${one.id}/refund`, hqToken);
  await call(server.base, 'POST', `/api/online-payments/${one.id}/refund`, hqToken);
  assert.equal(refunds, count + 1);
  assert.equal(await balanceOf(online.id), before - 100);
  const order = await prisma.franchiseOrder.findUniqueOrThrow({ where: { id: placed.id } });
  assert.equal(order.paymentStatus, 'UNPAID');
  const owed = (await prisma.franchise.findUniqueOrThrow({ where: { id: branch.id } })).outstandingAmount;
  assert.equal(owed, 100);
});

test('counter bill: HQ only, made once and paid Online; sold-out stock keeps the money visible', async () => {
  const p = await product(3);
  const bill = (quantity: number) => ({ purpose: 'COUNTER_BILL', bill: { items: [{ productId: p.id, quantity, price: 100 }], subTotal: 0, taxAmount: 0, discountAmount: 0, totalAmount: 1 } });
  assert.equal((await start(branchToken, bill(1))).status, 403);
  const a = (await start(hqToken, bill(2))).body, b = (await start(hqToken, bill(2))).body;
  assert.equal(await prisma.order.count({ where: { orderItems: { some: { productId: p.id } } } }), 0);
  const paid = pay(a.razorpayOrderId, a.amountPaise);
  const [x, y] = await Promise.all([confirm(hqToken, a, paid), confirm(hqToken, a, paid)]);
  assert.deepEqual([x.body.status, y.body.status], ['POSTED', 'POSTED']);
  const bills = await prisma.order.findMany({ where: { orderItems: { some: { productId: p.id } } }, include: { payments: true } });
  assert.equal(bills.length, 1);
  assert.deepEqual([bills[0].paymentStatus, bills[0].payments[0].paymentMode, bills[0].payments[0].accountId], ['PAID', 'ONLINE', online.id]);
  const late = (await confirm(hqToken, b, pay(b.razorpayOrderId, b.amountPaise))).body;
  assert.equal(late.status, 'PAID');
  assert.match(late.problem, /Out of stock/i);
  assert.equal((await call(server.base, 'GET', '/api/online-payments?status=PROBLEM', hqToken)).body.items.some((r: any) => r.id === b.id), true);
});

test('a request cannot claim an online payment that Razorpay did not confirm', async () => {
  const p = await product();
  const body = { items: [{ productId: p.id, quantity: 1, price: 100 }], subTotal: 100, taxAmount: 5, discountAmount: 0, totalAmount: 105, paidAmount: 105, paymentMode: 'ONLINE', onlinePayment: { id: 'x', amount: 105, reference: 'x' } };
  const answer = await call(server.base, 'POST', '/api/orders/checkout', hqToken, body);
  assert.notEqual(answer.status, 201);
  assert.match(answer.body.error, /Razorpay confirms/);
  await assert.rejects(FinanceService.createPayment({ amount: 5, flow: 'IN', method: 'UPI', sourceAccount: online.id, entityType: 'CUSTOMER' }), /Razorpay confirms/);
});

test('payment link for an invoice: part payment, fee booked, Online goes down by the fee', async () => {
  const p = await product();
  const customer = await prisma.customer.create({ data: { name: `Buyer ${uid()}`, franchiseId: hq.id } });
  const sale = await call(server.base, 'POST', '/api/orders/checkout', hqToken, { customerId: customer.id, creditSale: true, paidAmount: 0, items: [{ productId: p.id, quantity: 1, price: 100 }], subTotal: 100, taxAmount: 5, discountAmount: 0, totalAmount: 105, paymentMode: 'CASH' });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  const invoiceId = sale.body.invoice.id;
  assert.equal((await start(hqToken, { purpose: 'INVOICE', invoiceId, amount: 500 })).status, 400);
  const link = (await start(hqToken, { purpose: 'INVOICE', invoiceId, amount: 60, asLink: true })).body;
  assert.match(link.paymentLinkUrl, /^https/);
  const row = await prisma.onlinePayment.findUniqueOrThrow({ where: { id: link.id } });
  const paid = pay('order_of_link', 6000); paid.fee = 142;
  Object.assign(links.get(row.paymentLinkId!)!, { status: 'paid', payments: [{ payment_id: paid.id, status: 'captured' }] });
  const before = await balanceOf(online.id);
  assert.equal(await hook({ event: 'payment_link.paid', payload: { payment: { entity: paid }, payment_link: { entity: { id: row.paymentLinkId } } } }), 200);
  assert.equal(Math.round((await balanceOf(online.id) - before) * 100), 6000 - 142);
  await OnlinePaymentService.sweep();
  assert.equal(await prisma.expense.count({ where: { category: 'Payment Gateway Charges' } }), 1);
  assert.equal(await FinanceService.getInvoicePaidAmount(prisma, invoiceId), 60);
  const ledger = await prisma.customerLedger.findMany({ where: { customerId: customer.id } });
  assert.equal(ledger.reduce((s, l) => s + (l.type === 'DEBIT' ? l.amount : -l.amount), 0), 45);
});

test('closing old accounts: unused ones go, used ones keep their history at zero balance', async () => {
  const f = await createFranchise('Old accounts');
  const make = (name: string) => prisma.account.create({ data: { name: `${name} ${uid()}`, type: 'CASH', balance: 500, franchiseId: f.id } });
  const unused = await make('Unused'), used = await make('Used');
  await FinanceService.createPayment({ amount: 200, flow: 'IN', method: 'CASH', sourceAccount: used.id, franchiseId: f.id, entityType: 'CUSTOMER' });
  const plan = await closeOldAccounts(false);
  assert.equal(plan.find(r => r.name === used.name)!.action, 'close');
  assert.equal(await balanceOf(used.id), 700);
  await closeOldAccounts(true);
  assert.equal(await prisma.account.findUnique({ where: { id: unused.id } }), null);
  const closed = await prisma.account.findUniqueOrThrow({ where: { id: used.id }, include: { payments: true } });
  assert.deepEqual([closed.status, closed.balance, closed.payments.length], ['INACTIVE', 0, 2]);
  assert.deepEqual((await prisma.account.findMany({ where: { franchiseId: f.id, status: 'ACTIVE' } })).map(a => a.name), ['Cash']);
  await FinanceService.createPayment({ amount: 50, flow: 'IN', method: 'CASH', franchiseId: f.id, entityType: 'CUSTOMER' });
  const cash = await prisma.account.findFirstOrThrow({ where: { franchiseId: f.id, status: 'ACTIVE' } });
  assert.equal(cash.balance, 50);
  assert.equal((await closeOldAccounts(true)).length, 0);
});
