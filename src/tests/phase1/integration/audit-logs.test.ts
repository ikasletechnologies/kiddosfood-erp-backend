// The Audit Logs page shows what every module recorded, not only user changes.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, ensureHq, createUser, createFranchise, tokenFor, startServer, call } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';
import { AuditService } from '../../../modules/audit/audit.service';

requireTestDatabase();
console.log = () => {};

let srv: { base: string; close: () => Promise<void> };
let admin: any, branch: any, branchAdmin: any;
const at = (minute: number) => new Date(Date.UTC(2031, 0, 5, 10, minute));

before(async () => {
  await ensureHq();
  admin = await createUser('SUPER_ADMIN', null);
  branch = await createFranchise('Audited');
  branchAdmin = await createUser('FRANCHISE_ADMIN', branch.id);
  await prisma.auditLog.createMany({ data: [
    { module: 'INVENTORY', action: 'STOCK_ADJUSTMENT', recordId: 'item-1', oldValue: { stock: 0 }, newValue: { stock: 100 }, performedBy: admin.id, timestamp: at(1) },
    { module: 'FRANCHISE_ORDER', action: 'STATUS_DELIVERED', recordId: 'fo-1', newValue: { status: 'DELIVERED' }, performedBy: branchAdmin.id, timestamp: at(3) },
    { module: 'RECIPE', action: 'EXPENSE_CONFIG_UPDATE', performedBy: 'SYSTEM', timestamp: at(4) },
  ] });
  await prisma.activityLog.create({ data: { userId: admin.id, action: 'USER_UPDATED', entityType: 'USER', entityId: 'u-1', targetFranchiseId: branch.id, details: {}, createdAt: at(2) } });
  srv = await startServer();
});
after(async () => { await srv?.close(); });

const day = 'startDate=2031-01-05T00:00:00.000Z&endDate=2031-01-05T23:59:59.999Z';
const logs = async (query: string, user = admin) => call(srv.base, 'GET', `/api/audit/logs?${day}${query}`, tokenFor(user));
const actions = (r: any) => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.map((l: any) => l.action); };

test('both logs come back in one list, newest first, with who did it', async () => {
  const r = await logs('');
  assert.deepEqual(actions(r), ['EXPENSE_CONFIG_UPDATE', 'STATUS_DELIVERED', 'USER_UPDATED', 'STOCK_ADJUSTMENT']);
  const [system, delivered, , stock] = r.body;
  assert.deepEqual(system.user, { fullName: 'SYSTEM', role: 'SYSTEM' });
  assert.equal(delivered.user.fullName, branchAdmin.fullName);
  assert.equal(delivered.franchise.name, branch.name);
  assert.equal(stock.entityType, 'INVENTORY');
  assert.equal(stock.entityId, 'item-1');
  assert.deepEqual(stock.details, { before: { stock: 0 }, after: { stock: 100 } });
  assert.equal(stock.franchise, null);
});

test('pages join the two logs without gaps or repeats', async () => {
  const pages: string[] = [];
  for (const skip of [0, 1, 2, 3, 4]) pages.push(...actions(await logs(`&take=1&skip=${skip}`)));
  assert.deepEqual(pages, ['EXPENSE_CONFIG_UPDATE', 'STATUS_DELIVERED', 'USER_UPDATED', 'STOCK_ADJUSTMENT']);
});

test('filters apply to both logs', async () => {
  assert.deepEqual(actions(await logs(`&userId=${admin.id}`)), ['USER_UPDATED', 'STOCK_ADJUSTMENT']);
  assert.deepEqual(actions(await logs('&entityType=INVENTORY')), ['STOCK_ADJUSTMENT']);
  assert.deepEqual(actions(await logs(`&franchiseId=${branch.id}`)), ['STATUS_DELIVERED', 'USER_UPDATED']);
  assert.equal(AuditService.MAX_LOGS, 2000);
});

test('a branch cannot read the logs', async () => {
  assert.equal((await logs('', branchAdmin)).status, 403);
});
