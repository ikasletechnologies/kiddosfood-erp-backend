// Fixes from docs/erp-360-audit/33_ANTIGRAVITY_FINDINGS_REVALIDATION.md (security, money, stock).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { requireTestDatabase, ensureHq, createFranchise, createUser, createAccount, balanceOf, tokenFor, startServer, call, uid } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';
import { InventoryService } from '../../../modules/inventory/inventory.service';
import { ProductionService } from '../../../modules/production/production.service';

requireTestDatabase();
console.log = () => {};

let srv: { base: string; close: () => Promise<void> };
let hq: any, A: any, B: any, admin: any, faA: any, faB: any;

before(async () => {
  hq = await ensureHq();
  [A, B] = [await createFranchise('FA'), await createFranchise('FB')];
  admin = await createUser('SUPER_ADMIN', null);
  faA = await createUser('FRANCHISE_ADMIN', A.id);
  faB = await createUser('FRANCHISE_ADMIN', B.id);
  srv = await startServer();
});
after(async () => { await srv?.close(); });

const api = (method: string, path: string, body?: any, user: any = faA) => call(srv.base, method, path, user ? tokenFor(user) : undefined as any, body);
const session = (userId: string) => prisma.refreshToken.create({ data: { userId, token: `rt-${uid()}`, expiresAt: new Date(Date.now() + 1e8) } });
const both = (a: () => Promise<any>, n = 3) => Promise.all(Array.from({ length: n }, a));
const item = (franchiseId: string | null, qty: number, extra: any = {}) => prisma.inventoryItem.create({ data: { name: `Item ${uid()}`, sku: `SKU-${uid()}`, category: 'FINISHED_GOOD', unit: 'PC', currentStock: qty, costPrice: 12, franchiseId, ...extra } });

test('SEC-02: logout without a token ends nobody\'s session', async () => {
  const s = await session(faB.id);
  await api('POST', '/api/auth/logout', {}, null);
  assert.ok(await prisma.refreshToken.findUnique({ where: { id: s.id } }));
  await api('POST', '/api/auth/logout', { refreshToken: s.token }, null);
  assert.equal(await prisma.refreshToken.findUnique({ where: { id: s.id } }), null);
});

test('SEC-08: business partners stay inside their branch', async () => {
  const made = await api('POST', '/api/business-partners', { name: 'P', type: 'RETAILER', franchiseId: B.id });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const p = made.body;
  assert.equal(p.franchiseId, A.id);
  const seen = await api('GET', `/api/business-partners?franchiseId=${A.id}`, undefined, faB);
  assert.equal(seen.status, 200);
  assert.ok(!seen.body.some((x: any) => x.id === p.id));
  assert.equal((await api('DELETE', `/api/business-partners/${p.id}`, undefined, faB)).status, 403);
  assert.equal((await api('DELETE', `/api/business-partners/${p.id}`)).status, 200);
});

test('SEC-10: a branch raises stock requests only for itself', async () => {
  const i = await item(null, 5);
  const r = await api('POST', '/api/logistics/requests', { franchiseId: B.id, items: [{ inventoryItemId: i.id, requestedQty: 1 }] });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.franchiseId, A.id);
  // LOG-12: approved once only
  const ok = await both(() => api('PATCH', `/api/logistics/requests/${r.body.id}/approve`, { approvedItems: [{ itemId: i.id, approvedQty: 1 }] }, admin));
  assert.deepEqual(ok.map(x => x.status).sort(), [200, 409, 409]);
});

test('SEC-22: a branch cannot attach a file to another branch\'s order', async () => {
  const customer = await prisma.customer.create({ data: { name: 'C', phone: `9${Date.now()}`.slice(0, 10), franchiseId: B.id } });
  const so = await prisma.salesOrder.create({ data: { orderNumber: `SO-${uid()}`, customerId: customer.id, subTotal: 1, taxAmount: 0, totalAmount: 1 } });
  const body = { entityType: 'SALES_ORDER', entityId: so.id, kind: 'DOCUMENT', fileName: 'a.txt', mimeType: 'text/plain', dataBase64: 'aGk=' };
  assert.equal((await api('POST', '/api/attachments', body)).status, 403);
  assert.equal((await api('POST', '/api/attachments', body, faB)).status, 200);
});

test('SEC-24: wrong passwords and OTPs are limited', async () => {
  const u = await createUser('FRANCHISE_ADMIN', A.id);
  const login = (password: string) => api('POST', '/api/auth/login', { identifier: u.email, password }, null);
  for (let i = 0; i < 10; i++) assert.equal((await login('wrong-password')).status, 401);
  assert.equal((await login('wrong-password')).status, 429);
  const order = await prisma.order.create({ data: { invoiceNum: `I-${uid()}`, franchiseId: A.id, subTotal: 1, taxAmount: 0, totalAmount: 1 } });
  const d = await prisma.delivery.create({ data: { orderId: order.id, customerPhone: '9', otp: '1234' } });
  const list = await api('GET', '/api/delivery/active');
  assert.ok(list.body.some((x: any) => x.id === d.id) && !JSON.stringify(list.body).includes('"otp"'));
  for (let i = 0; i < 5; i++) assert.equal((await api('POST', '/api/delivery/verify', { id: d.id, otp: '0000' })).status, 400);
  assert.equal((await api('POST', '/api/delivery/verify', { id: d.id, otp: '1234' })).status, 429);
});

test('SEC-26: changing a password needs the old one and ends other sessions', async () => {
  const u = await createUser('FRANCHISE_ADMIN', A.id);
  await prisma.user.update({ where: { id: u.id }, data: { passwordHash: await bcrypt.hash('old-password', 4) } });
  const [mine, other] = [await session(u.id), await session(u.id)];
  assert.equal((await api('PATCH', '/api/me/password', { password: 'new-password' }, u)).status, 400);
  assert.equal((await api('PATCH', '/api/me/password', { password: 'new-password', currentPassword: 'nope' }, u)).status, 400);
  assert.equal((await api('PATCH', '/api/me/password', { password: 'new-password', currentPassword: 'old-password', refreshToken: mine.token }, u)).status, 200);
  const revoked = async (id: string) => (await prisma.refreshToken.findUniqueOrThrow({ where: { id } })).isRevoked;
  assert.deepEqual([await revoked(mine.id), await revoked(other.id)], [false, true]);
});

test('LOG-05: a cheque posts its money once and cannot be re-cleared', async () => {
  const bank = await createAccount(A.id, 1000, 'BANK' as any);
  const c = await prisma.cheque.create({ data: { chequeNumber: uid(), bankName: 'B', payeeName: 'P', amount: 100, type: 'RECEIVABLE', issueDate: new Date(), dueDate: new Date(), franchiseId: A.id } as any });
  const set = (status: string) => api('PATCH', `/api/cheques/${c.id}/status`, { status, accountId: bank.id });
  const res = await both(() => set('CLEARED'));
  assert.ok(res.every(r => r.status === 200), JSON.stringify(res.map(r => r.body)));
  assert.equal(await balanceOf(bank.id), 1100);
  assert.equal((await set('PENDING')).status, 400);
  assert.equal(await balanceOf(bank.id), 1100);
});

test('LOG-11: a transfer leaves and arrives once, and reaches HQ stock', async () => {
  const src = await item(A.id, 10);
  const hqItem = await item(null, 0, { sku: src.sku });
  const t = await prisma.stockTransfer.create({ data: { fromBranchId: A.id, toBranchId: hq.id, status: 'PENDING', items: { create: [{ inventoryItemId: src.id, quantity: 4 }] } } as any });
  const { LogisticsService } = await import('../../../modules/logistics/logistics.service');
  const actor: any = { userId: admin.id, role: 'SUPER_ADMIN' };
  const run = async (f: () => Promise<any>) => (await Promise.allSettled([f(), f(), f()])).filter(r => r.status === 'fulfilled').length;
  assert.equal(await run(() => LogisticsService.dispatchTransfer(t.id, actor)), 1);
  assert.equal(await run(() => LogisticsService.completeTransfer(t.id, actor)), 1);
  const stock = async (id: string) => (await prisma.inventoryItem.findUniqueOrThrow({ where: { id } })).currentStock;
  assert.deepEqual([await stock(src.id), await stock(hqItem.id)], [6, 4]);
});

test('LOG-18: the opening balance is saved with the customer', async () => {
  const r = await api('POST', '/api/customers', { name: 'Open', phone: `8${Date.now()}`.slice(0, 10), openingBalance: 250 });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.body));
  const rows = await prisma.customerLedger.findMany({ where: { customerId: r.body.id } });
  assert.deepEqual(rows.map(x => [x.type, x.amount]), [['DEBIT', 250]]);
});

test('LOG-21: parallel payroll runs give one payslip per employee', async () => {
  const u = await createUser('FRANCHISE_ADMIN', A.id);
  const emp = await prisma.employee.create({ data: { userId: u.id, employeeCode: `E-${uid()}`, dateOfJoining: new Date(), salary: 30000 } });
  const runs = [await prisma.payroll.create({ data: { month: 3, year: 2031 } }), await prisma.payroll.create({ data: { month: 3, year: 2031 } })];
  const res = await Promise.all([...runs, ...runs].map(r => api('POST', `/api/payroll/runs/${r.id}/process`, {}, admin)));
  assert.ok(res.every(r => r.status === 200), JSON.stringify(res.map(r => r.body)));
  assert.equal(await prisma.payslip.count({ where: { employeeId: emp.id } }), 1);
});

test('LOG-24: QC accepts a batch once', async () => {
  const sku = `FG-${uid()}`;
  const product = await prisma.product.create({ data: { name: sku, sku, basePrice: 10 } });
  const inv = await item(null, 0, { sku, name: sku });
  const batch = await prisma.productBatch.create({ data: { batchCode: `PB-${uid()}`, productId: product.id, quantity: 10, franchiseId: hq.id } as any });
  const res = await Promise.allSettled([1, 2, 3].map(() => ProductionService.inspectBatch({ batchId: batch.id, rejectionQty: 0 })));
  const done = res.filter(r => r.status === 'fulfilled').length;
  assert.equal(done, 1, JSON.stringify(res.map((r: any) => r.reason?.message)));
  assert.ok((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: inv.id } })).currentStock <= 10);
});

test('LOG-02: dispatching a reservation never takes a lot below zero', async () => {
  const { InventoryReservationService } = await import('../../../modules/inventory/inventory-reservation.service');
  const i = await item(null, 0);
  await prisma.$transaction(tx => InventoryService.recordMovement(tx, { itemId: i.id, type: 'PURCHASE_IN', quantity: 10, referenceType: 'TEST_FIXTURE', receiveAtCost: { unitCost: 5, batchNumber: uid() } }));
  const lot = await prisma.inventoryBatch.findFirstOrThrow({ where: { inventoryItemId: i.id } });
  const fo = await prisma.franchiseOrder.create({ data: { orderNumber: `FO-${uid()}`, franchiseId: A.id, totalAmount: 1 } });
  await prisma.inventoryReservation.create({ data: { franchiseOrderId: fo.id, allocations: { create: [{ inventoryItemId: i.id, inventoryBatchId: lot.id, reservedQty: 8 }] } } as any });
  await prisma.inventoryBatch.update({ where: { id: lot.id }, data: { currentQty: 3 } });
  await assert.rejects(prisma.$transaction(tx => InventoryReservationService.consumeReservation(tx, fo.id)), /no longer has/);
  assert.equal((await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: lot.id } })).currentQty, 3);
});

test('SEC-07: a lead can be given only to a user of its own branch', async () => {
  const pipeline = await prisma.pipeline.create({ data: { name: `Pipe ${uid()}` } });
  const body = { pipelineId: pipeline.id, contactName: 'Lead' };
  assert.equal((await api('POST', '/api/crm/leads', { ...body, assigneeId: faB.id })).status, 403);
  const made = await api('POST', '/api/crm/leads', { ...body, assigneeId: faA.id });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal((await api('PATCH', `/api/crm/leads/${made.body.id}`, { assigneeId: faB.id })).status, 403);
  assert.equal((await api('PATCH', `/api/crm/leads/${made.body.id}`, { contactName: 'New', creatorId: faB.id })).status, 200);
  const saved = await prisma.lead.findUnique({ where: { id: made.body.id } });
  assert.deepEqual([saved!.contactName, saved!.creatorId, saved!.assigneeId], ['New', faA.id, faA.id]);
});

test('LOG-40: expenses saved together, or after a backdated one, get their own numbers', async () => {
  const expense = (extra: any = {}) => api('POST', '/api/accounting/expenses', { category: 'RENT', amount: 10, ...extra });
  const old = await expense({ date: '2020-01-01' });
  assert.equal(old.status, 201, JSON.stringify(old.body));
  const made = await both(() => expense(), 4);
  assert.deepEqual(made.map(m => m.status), [201, 201, 201, 201], JSON.stringify(made.map(m => m.body)));
  const numbers = (await prisma.expense.findMany({ where: { franchiseId: A.id } })).map(e => e.expenseNumber);
  assert.equal(numbers.length, 5);
  assert.equal(new Set(numbers).size, 5);
});

test('SEC-05: sales analytics show a branch only its own sales', async () => {
  const customer = await prisma.customer.create({ data: { name: `C ${uid()}`, phone: uid(), franchiseId: B.id } });
  await prisma.quotation.create({ data: { quotationNumber: `EST-${uid()}`, customerId: customer.id, customerName: customer.name, createdBy: faB.id, subTotal: 5, taxAmount: 0, totalAmount: 5 } });
  const count = async (user: any) => {
    const r = await api('GET', '/api/sales/analytics', undefined, user);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.totalQuotations;
  };
  assert.deepEqual([await count(faA), await count(faB)], [0, 1]);
  assert.ok(await count(admin) >= 1);
});

test('SEC-21: an attachment must really be the type it says', async () => {
  const customer = await prisma.customer.create({ data: { name: `C ${uid()}`, phone: uid(), franchiseId: A.id } });
  const order = await prisma.salesOrder.create({ data: { orderNumber: `SO-${uid()}`, customerId: customer.id, createdBy: faA.id, subTotal: 1, taxAmount: 0, totalAmount: 1 } as any });
  const send = (text: string) => api('POST', '/api/attachments', { entityType: 'SALES_ORDER', entityId: order.id, fileName: 'a.pdf', mimeType: 'application/pdf', dataBase64: Buffer.from(text).toString('base64') });
  assert.equal((await send('<script>alert(1)</script>')).status, 422);
  const ok = await send('%PDF-1.4\n%%EOF');
  assert.ok(ok.status < 300, JSON.stringify(ok.body));
});
