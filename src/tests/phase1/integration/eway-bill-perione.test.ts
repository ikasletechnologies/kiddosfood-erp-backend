/** E-Way Bill lifecycle through Perione, with the provider's HTTP API faked. */
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import prisma from '../../../lib/prisma';
import { EWayBillService } from '../../../modules/eway-bill/ewaybill.service';
import { createUser, ensureHq, requireTestDatabase } from '../helpers/fixtures';

const GSTIN = '33AAAAA0000A1Z5';
const realFetch = globalThis.fetch;
let admin: any;
let sent: string[];
let respond: (path: string, body: any) => unknown;
let docSeq = 0;

const ist = (offsetMs: number) => {
  const d = new Date(Date.now() + offsetMs + 330 * 60_000).toISOString();
  return `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)} ${d.slice(11, 19)}`;
};
const DAY = 86_400_000;
let nextNumber = 310000000000;
const issue = (n = ++nextNumber) => ({ status_cd: '1', data: { ewayBillNo: n, ewayBillDate: ist(0), validUpto: ist(DAY) } });

const draft = () => EWayBillService.create(admin, {
  sourceType: 'MANUAL', supplyType: 'O', subSupplyType: '1', docType: 'INV', docNo: `MAN-${++docSeq}`, docDate: new Date().toISOString(), transactionType: 1,
  fromGstin: GSTIN, fromTradeName: 'Test Foods', fromAddr1: 'Street 1', fromPlace: 'Chennai', fromPincode: '600001', fromStateCode: 33, actFromStateCode: 33,
  toGstin: 'URP', toTradeName: 'Buyer', toAddr1: 'Street 2', toPlace: 'Coimbatore', toPincode: '641004', toStateCode: 33, actToStateCode: 33,
  transMode: '1', vehicleNo: 'TN01AB1234', transDistance: 100, vehicleType: 'R',
  items: [{ productName: 'Appam', hsnCode: '1905', quantity: 1, qtyUnit: 'PCS', taxableAmount: 100, gstRate: 5 }],
});

before(async () => {
  requireTestDatabase();
  await ensureHq();
  const user = await createUser('SUPER_ADMIN', null);
  admin = { userId: user.id, role: 'SUPER_ADMIN' };
  Object.assign(process.env, { EWAY_BILL_PROVIDER: 'PERIONE', PERIONE_ENV: 'production', PERIONE_EMAIL: 'erp@example.com', PERIONE_CLIENT_ID: 'fixture-client', PERIONE_CLIENT_SECRET: 'fixture-secret', PERIONE_GSTIN: GSTIN, PERIONE_EWAY_USERNAME: 'fixture-user', PERIONE_EWAY_PASSWORD: 'fixture-password', PERIONE_IP_ADDRESS: '203.0.113.10' });
  globalThis.fetch = (async (url: any, init: any) => {
    const u = new URL(String(url));
    assert.equal(u.hostname, 'api.perione.in', 'no other host may be called');
    const path = u.pathname.split('/').pop()!;
    if (path === 'authenticate') return Response.json({ status_cd: '1' });
    sent.push(path);
    return Response.json(respond(path, init.body ? JSON.parse(init.body) : Object.fromEntries(u.searchParams)));
  }) as typeof fetch;
});
beforeEach(() => { sent = []; process.env.PERIONE_ENV = 'production'; });
after(async () => { globalThis.fetch = realFetch; await prisma.$disconnect(); });

test('generate, change vehicle, sync and cancel all go through the API', async () => {
  respond = path => path === 'genewaybill' ? issue() : path === 'vehewb' ? { status_cd: '1', data: { vehUpdDate: ist(0), validUpto: ist(2 * DAY) } }
    : path === 'getewaybill' ? { status_cd: '1', data: { ewbNo: nextNumber, status: 'ACT', validUpto: ist(3 * DAY) } } : { status_cd: '1', data: { cancelDate: ist(0) } };
  const row = await draft();
  assert.equal((await EWayBillService.validateDraft(admin, row.id)).generationAvailable, true);
  const done = await EWayBillService.submit(admin, row.id);
  assert.deepEqual([done.status, done.ewbNumber, done.provider, done.generatorGstin], ['GENERATED', String(nextNumber), 'PERIONE_PRODUCTION', GSTIN]);
  await EWayBillService.submit(admin, row.id);
  assert.deepEqual(sent, ['genewaybill'], 'a generated bill is never sent again');

  const moved = await EWayBillService.updateVehicle(admin, row.id, { transMode: '1', vehicleNo: 'TN02CD5678', fromPlace: 'Salem', fromStateCode: 33, reasonCode: '1' });
  assert.equal(moved.vehicleNo, 'TN02CD5678');
  assert.ok(moved.validUntil!.getTime() > done.validUntil!.getTime());
  const synced = await EWayBillService.reconcile(admin, row.id);
  assert.ok(synced.validUntil!.getTime() > moved.validUntil!.getTime());
  assert.equal((await EWayBillService.cancel(admin, row.id, { reasonCode: '2' })).status, 'CANCELLED');
  assert.deepEqual(sent, ['genewaybill', 'vehewb', 'getewaybill', 'canewb']);
});

test('a change the portal refuses is not saved', async () => {
  respond = path => path === 'genewaybill' ? issue() : { status_cd: '0', error: { errorCodes: '317' } };
  const row = await EWayBillService.submit(admin, (await draft()).id);
  await assert.rejects(EWayBillService.cancel(admin, row.id, { reasonCode: '2' }), /Could not cancel/);
  assert.equal((await EWayBillService.getById(admin, row.id)).status, 'GENERATED');
});

test('a rejected draft is marked failed with the reason and can be sent again', async () => {
  respond = () => ({ status_cd: '0', error: { errorCodes: '212' } });
  const row = await draft();
  await assert.rejects(EWayBillService.submit(admin, row.id), /Invalid Consignee GSTIN/);
  const failed = await EWayBillService.getById(admin, row.id);
  assert.equal(failed.status, 'FAILED');
  assert.match(failed.generationError!, /212/);
  respond = () => issue();
  assert.equal((await EWayBillService.submit(admin, row.id)).status, 'GENERATED');
});

test('a lost reply is checked, not resent: found bills are recorded', async () => {
  respond = () => { throw new Error('connection lost'); };
  const row = await draft();
  await assert.rejects(EWayBillService.submit(admin, row.id), /timed out/);
  await assert.rejects(EWayBillService.submit(admin, row.id), /Use reconcile/);
  assert.deepEqual(sent, ['genewaybill']);
  respond = path => path === 'getewaybill' ? { status_cd: '1', data: { ewbNo: nextNumber, status: 'ACT', validUpto: ist(DAY) } } : issue();
  const found = await EWayBillService.reconcile(admin, row.id);
  assert.deepEqual([found.status, found.ewbNumber], ['GENERATED', String(nextNumber)]);
});

test('a lost reply with no bill on the portal is released for retry only after a wait', async () => {
  respond = path => { if (path === 'genewaybill') throw new Error('connection lost'); return { status_cd: '0', error: { errorCodes: '325' } }; };
  const row = await draft();
  await assert.rejects(EWayBillService.submit(admin, row.id));
  await assert.rejects(EWayBillService.reconcile(admin, row.id), /few minutes/);
  await prisma.$executeRaw`UPDATE "EWayBill" SET "updatedAt" = now() - interval '1 day' WHERE id = ${row.id}`;
  assert.equal((await EWayBillService.reconcile(admin, row.id)).status, 'FAILED');
});

test('sandbox bills can be deleted, and production never touches them', async () => {
  process.env.PERIONE_ENV = 'sandbox';
  respond = () => issue();
  const guarded = globalThis.fetch;
  globalThis.fetch = ((u: any, i: any) => guarded(String(u).replace('staging.perione.in', 'api.perione.in'), i)) as typeof fetch;
  let row;
  try { row = await EWayBillService.submit(admin, (await draft()).id); } finally { globalThis.fetch = guarded; }
  assert.equal(row.provider, 'PERIONE_SANDBOX');
  process.env.PERIONE_ENV = 'production';
  await assert.rejects(EWayBillService.cancel(admin, row.id, { reasonCode: '2' }), /different provider setup/);
  await EWayBillService.remove(admin, row.id);
  assert.equal(await prisma.eWayBill.count({ where: { id: row.id } }), 0);
  const real = await EWayBillService.submit(admin, (await draft()).id);
  await assert.rejects(EWayBillService.remove(admin, real.id), /Only draft/);
});
