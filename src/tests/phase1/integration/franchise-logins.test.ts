// Only a Super Admin creates franchises and franchise logins, every franchise
// login belongs to a franchise, and a franchise sees HQ's real invoice.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, ensureHq, createFranchise, createUser, tokenFor, startServer, call, createStockedItem, uid } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';
import { AuthService } from '../../../modules/auth/auth.service';

requireTestDatabase();

let srv: { base: string; close: () => Promise<void> };
let hq: any, A: any, B: any, sa: any, faA: any;
const PASSWORD = 'Br4nchPass!';

before(async () => {
  hq = await ensureHq();
  A = await createFranchise('A');
  B = await createFranchise('B');
  sa = await createUser('SUPER_ADMIN', null);
  faA = await createUser('FRANCHISE_ADMIN', A.id);
  srv = await startServer();
});
after(async () => { await srv?.close(); });

const api = (method: string, path: string, user: any, body?: any) => call(srv.base, method, path, user && tokenFor(user), body);
const login = (identifier: string, password = PASSWORD) => call(srv.base, 'POST', '/api/auth/login', null, { identifier, password });
const newLogin = (extra: any = {}) => ({ fullName: 'Branch Admin', email: `b-${uid()}@test.local`, password: PASSWORD, ...extra });
const phone = () => `9${Math.floor(1e8 + Math.random() * 9e8)}`;
const newFranchise = () => ({ name: `Branch ${uid()}`, location: 'Salem', ownerName: 'Owner', contactNum: phone(), adminUser: newLogin() });

test('a Super Admin adds a franchise and its admin can sign in to that franchise', async () => {
  const body = newFranchise();
  const res = await api('POST', '/api/franchise', sa, body);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const signedIn = await login(body.adminUser.email);
  assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
  assert.equal(signedIn.body.user.role, 'FRANCHISE_ADMIN');
  assert.equal(signedIn.body.user.franchiseId, res.body.id);

  // Capitals and stray spaces in the address, or the mobile number, also work.
  for (const typed of [` ${body.adminUser.email} `, body.adminUser.email.toUpperCase(), body.contactNum]) {
    assert.equal((await login(typed)).status, 200, typed);
  }
  assert.equal((await login(body.adminUser.email, 'Wr0ngPass!')).status, 401);
  assert.equal((await login('%')).status, 401);
});

test('an address with "_" matches only itself, and old case twins each keep their own login', async () => {
  const hash = await AuthService.hashPassword(PASSWORD);
  const id = uid();
  const make = (email: string) => prisma.user.create({ data: { fullName: email, email, passwordHash: hash, role: 'FRANCHISE_ADMIN', franchiseId: A.id } });
  const under = await make(`a_${id}@test.local`);
  await make(`ax${id}@test.local`);
  assert.equal((await login(`A_${id}@test.local`)).body.user.id, under.id);
  const lower = await make(`twin-${id}@test.local`);
  const upper = await make(`Twin-${id}@test.local`);
  assert.equal((await login(lower.email!)).body.user.id, lower.id);
  assert.equal((await login(upper.email!)).body.user.id, upper.id);
  assert.equal((await login(`TWIN-${id}@test.local`)).status, 401);
});

test('a franchise admin cannot create a franchise, a login or an employee account, nor remove a franchise', async () => {
  const users = await prisma.user.count();
  const franchises = await prisma.franchise.count();
  for (const [method, path, body] of [
    ['POST', '/api/franchise', newFranchise()],
    ['POST', '/api/franchise', { ...newFranchise(), isHQ: true }],
    ['POST', '/api/users', newLogin({ role: 'FRANCHISE_ADMIN', franchiseId: A.id })],
    ['POST', '/api/auth/register', newLogin({ franchiseId: A.id })],
    ['POST', '/api/employees', { fullName: 'Cook', employeeCode: `E${uid()}`, password: PASSWORD }],
    ['PATCH', `/api/users/${faA.id}`, { role: 'SUPER_ADMIN' }],
    ['DELETE', `/api/franchise/${B.id}`, undefined],
    ['PATCH', `/api/franchise/${A.id}`, { status: 'INACTIVE' }],
  ] as const) {
    const res = await api(method, path, faA, body);
    assert.equal(res.status, 403, `${method} ${path}: ${JSON.stringify(res.body)}`);
  }
  assert.equal(await prisma.user.count(), users);
  assert.equal(await prisma.franchise.count(), franchises);
  assert.equal((await prisma.franchise.findUniqueOrThrow({ where: { id: B.id } })).status, 'ACTIVE');
  // Its own profile stays editable.
  assert.equal((await api('PATCH', `/api/franchise/${A.id}`, faA, { location: 'Erode', status: 'ACTIVE' })).status, 200);
});

test('a franchise login cannot be created without a franchise', async () => {
  for (const franchiseId of [undefined, '', 'null', 'no-such-franchise']) {
    for (const path of ['/api/users', '/api/auth/register']) {
      const body = newLogin({ franchiseId });
      const res = await api('POST', path, sa, body);
      assert.equal(res.status, 400, `${path} ${franchiseId}: ${JSON.stringify(res.body)}`);
      assert.equal(await prisma.user.count({ where: { email: body.email } }), 0);
    }
  }
  const body = newLogin({ role: 'FRANCHISE_ADMIN', franchiseId: B.id });
  assert.equal((await api('POST', '/api/users', sa, body)).status, 201);
  assert.equal((await login(body.email)).body.user.franchiseId, B.id);
  // The same address in capitals is the same login.
  assert.equal((await api('POST', '/api/users', sa, { ...body, email: body.email.toUpperCase() })).status, 400);
});

test('an employee record never becomes a working login', async () => {
  const employee = { fullName: 'Cook', employeeCode: `E${uid()}`, personalEmail: `e-${uid()}@test.local` };
  assert.equal((await api('POST', '/api/employees', sa, { ...employee, password: PASSWORD })).status, 400);
  assert.equal(await prisma.user.count({ where: { email: employee.personalEmail } }), 0);
  assert.equal((await api('POST', '/api/employees', sa, employee)).status, 201);
  assert.equal((await prisma.user.findUniqueOrThrow({ where: { email: employee.personalEmail } })).is_active, false);
});

test('a Super Admin links a stray login, edits it, blocks it and allows it again', async () => {
  const stray = await createUser('FRANCHISE_ADMIN', null, await AuthService.hashPassword(PASSWORD));
  const old = await login(stray.email!);
  assert.equal(old.status, 200);

  const linked = await api('PATCH', `/api/users/${stray.id}`, sa, { franchiseId: A.id });
  assert.equal(linked.status, 200, JSON.stringify(linked.body));
  // The old session still says "no franchise", so it must not be renewable.
  assert.equal((await call(srv.base, 'POST', '/api/auth/refresh', null, { refreshToken: old.body.refreshToken })).status, 401);
  assert.equal((await login(stray.email!)).body.user.franchiseId, A.id);

  // Unknown fields are ignored (the old screen sent roleId and always failed).
  const renamed = await api('PATCH', `/api/users/${stray.id}`, sa, { fullName: 'New Name', roleId: 'FRANCHISE_ADMIN', passwordHash: 'x' });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  assert.equal(renamed.body.fullName, 'New Name');
  assert.equal((await api('PATCH', `/api/users/${stray.id}`, sa, { franchiseId: '' })).status, 400);

  assert.equal((await api('PATCH', `/api/users/${stray.id}`, sa, { is_active: false })).status, 200);
  assert.equal((await login(stray.email!)).status, 403);
  assert.equal((await api('PATCH', `/api/users/${stray.id}`, sa, { is_active: true })).status, 200);
  assert.equal((await login(stray.email!)).status, 200);
});

test('deleting a franchise ends access for its logins', async () => {
  const body = newFranchise();
  const created = await api('POST', '/api/franchise', sa, body);
  const session = await login(body.adminUser.email);
  assert.equal((await api('DELETE', `/api/franchise/${created.body.id}`, sa)).status, 200);
  assert.equal((await login(body.adminUser.email)).status, 403);
  assert.equal((await call(srv.base, 'POST', '/api/auth/refresh', null, { refreshToken: session.body.refreshToken })).status, 403);
});

test('"View Invoice" shows the invoice HQ saved: number, lines, tax and total', async () => {
  const sku = `FG-${uid().toUpperCase()}-500G`;
  const item = await createStockedItem({ franchiseId: null, qty: 50, category: 'FINISHED_GOOD', sku, franchisePrice: 70 });
  await prisma.inventoryItem.update({ where: { id: item.id }, data: { customerPrice: 100, dealerPrice: 80, gstRate: 5 } });
  const product = await prisma.product.create({ data: { name: item.name, sku, basePrice: 70, taxPercent: 5, productType: 'FINISHED_GOOD', category: 'FINISHED_GOOD' } });

  const order = await api('POST', '/api/franchise-orders', faA, { orderType: 'STOCK', items: [{ productId: product.id, quantity: 2 }] });
  assert.equal(order.status, 201, JSON.stringify(order.body));
  const before = await api('GET', `/api/franchise-orders/${order.body.id}/invoice`, faA);
  assert.equal(before.status, 200);
  assert.equal(before.body.billed, false);
  assert.equal(before.body.invoiceNumber, null, 'no invented invoice number');

  // HQ sends 3, not the 2 ordered, and adds delivery.
  const bill = await api('POST', '/api/sales/invoices', sa, {
    franchiseId: hq.id, partyType: 'FRANCHISE', partyId: A.id, sourceFranchiseOrderId: order.body.id, pendingAllocationConfirmed: true,
    deliveryCharge: 40, stateOfSupply: 'Tamil Nadu',
    items: [{ productId: product.id, productName: product.name, quantity: 3, unit: 'PC', price: 70 }],
  });
  assert.equal(bill.status, 201, JSON.stringify(bill.body));

  const seen = await api('GET', `/api/franchise-orders/${order.body.id}/invoice`, faA);
  assert.equal(seen.body.billed, true);
  assert.equal(seen.body.invoiceNumber, bill.body.order.invoiceNum);
  assert.deepEqual(seen.body.lineItems.map((l: any) => [l.quantity, l.unitPrice, l.gstRate, l.subtotal, l.total]), [[3, 70, 5, 210, 220.5]]);
  assert.equal(seen.body.cgst + seen.body.sgst + seen.body.igst, 10.5);
  assert.equal(seen.body.grandTotal, 260.5);
  assert.equal(seen.body.grandTotal, bill.body.finalAmount);
  assert.equal(seen.body.stateOfSupply, 'Tamil Nadu');
});
