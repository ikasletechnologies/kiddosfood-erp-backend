// Editing a bank/cash/UPI account: the name any time, the type and opening
// balance only until the account is used.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, ensureHq, createFranchise, createUser, createAccount, balanceOf, tokenFor, startServer, call, uid } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';

requireTestDatabase();

let srv: { base: string; close: () => Promise<void> };
let hq: any, sa: any, A: any, B: any, faA: any;
const edit = (id: string, user: any, body: any) => call(srv.base, 'PATCH', `/api/accounts/${id}`, tokenFor(user), body);

before(async () => {
  hq = await ensureHq();
  sa = await createUser('SUPER_ADMIN', null);
  A = await createFranchise('AA'); B = await createFranchise('BB');
  faA = await createUser('FRANCHISE_ADMIN', A.id);
  srv = await startServer();
});
after(async () => { await srv.close(); await prisma.$disconnect(); });

test('an unused account: name, type and opening balance can be corrected, and it is logged', async () => {
  const acc = await createAccount(hq.id, 100, 'CASH');
  const name = `HDFC ${uid()}`;
  const res = await edit(acc.id, sa, { name: `  ${name} `, type: 'BANK', balance: 2500, franchiseId: A.id, status: 'INACTIVE' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const saved = await prisma.account.findUniqueOrThrow({ where: { id: acc.id } });
  assert.deepEqual([saved.name, saved.type, saved.balance], [name, 'BANK', 2500]);
  // Nothing else in the body is taken.
  assert.deepEqual([saved.franchiseId, saved.status], [hq.id, 'ACTIVE']);
  const log = await prisma.auditLog.findFirstOrThrow({ where: { recordId: acc.id, action: 'ACCOUNT_UPDATED' } });
  assert.deepEqual(log.oldValue, { name: acc.name, type: 'CASH', balance: 100 });
  assert.equal(log.performedBy, sa.id);
});

test('a used account: only the name changes; type and balance are refused', async () => {
  const acc = await createAccount(hq.id, 500, 'BANK');
  await prisma.payment.create({ data: { paymentNumber: `PAY-${uid()}`, paidAmount: 500, status: 'PAID', flow: 'IN', sourceModule: 'MANUAL', linkedDocType: 'DIRECT', accountId: acc.id, createdBy: sa.id } as any });
  for (const body of [{ type: 'CASH' }, { balance: 9999 }, { name: 'Sneaky', balance: 9999 }]) {
    const res = await edit(acc.id, sa, body);
    assert.equal(res.status, 400);
    assert.match(res.body.error, /already has transactions/);
  }
  assert.equal(await balanceOf(acc.id), 500);
  const name = `SBI ${uid()}`;
  assert.equal((await edit(acc.id, sa, { name, type: 'BANK', balance: 500 })).status, 200);
  assert.equal((await prisma.account.findUniqueOrThrow({ where: { id: acc.id } })).name, name);
  const list = await call(srv.base, 'GET', '/api/accounts', tokenFor(sa));
  const row = list.body.find((a: any) => a.id === acc.id);
  assert.equal(row.hasHistory, true);
  assert.equal('_count' in row, false);
});

test('bad values and names already in use are refused', async () => {
  const acc = await createAccount(hq.id, 0), other = await createAccount(null, 0), branch = await createAccount(A.id, 0);
  for (const body of [{ name: '  ' }, { name: other.name.toUpperCase() }, { type: 'GOLD' }, { balance: 'abc' }, { balance: 2e12 }]) {
    assert.equal((await edit(acc.id, sa, body)).status, 400, JSON.stringify(body));
  }
  // Another franchise may use the same name.
  assert.equal((await edit(acc.id, sa, { name: branch.name })).status, 200);
  assert.equal((await edit('no-such-account', sa, { name: 'X' })).status, 404);
});

test('a franchise edits its own accounts only', async () => {
  const mine = await createAccount(A.id, 0), theirs = await createAccount(B.id, 0), hqs = await createAccount(null, 0);
  assert.equal((await edit(mine.id, faA, { name: `Mine ${uid()}` })).status, 200);
  for (const acc of [theirs, hqs]) {
    const res = await edit(acc.id, faA, { name: 'Taken' });
    assert.ok([403, 404].includes(res.status), String(res.status));
    assert.equal((await prisma.account.findUniqueOrThrow({ where: { id: acc.id } })).name, acc.name);
  }
});
