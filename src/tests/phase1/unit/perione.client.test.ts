import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PerioneClient, PerioneError } from '../../../modules/eway-bill/perione.client';
import { ewbGateway } from '../../../modules/eway-bill/eway-gateway';

const env = { PERIONE_ENV: 'sandbox', PERIONE_EMAIL: 'erp@example.com', PERIONE_CLIENT_ID: 'fixture-client', PERIONE_CLIENT_SECRET: 'fixture-secret', PERIONE_GSTIN: '33AAAAA0000A1Z5', PERIONE_EWAY_USERNAME: 'fixture-user', PERIONE_EWAY_PASSWORD: 'fixture-password', PERIONE_IP_ADDRESS: '203.0.113.10' };
const OWN = '33BBBBB0000B1Z5';
const issued = { status_cd: '1', data: { ewayBillNo: 123456789012, ewayBillDate: '14/12/2026 11:17:00 AM', validUpto: '15/12/2026 11:59:00 PM' } };
const ok = { status_cd: '1', status_desc: 'success' };

function setup(replies: Array<unknown | (() => Response)>, overrides = {}) {
  const calls: Array<{ url: URL; init: any }> = [];
  const client = new PerioneClient({ ...env, ...overrides } as any, (async (url: any, init: any) => {
    calls.push({ url: new URL(url), init });
    const reply = replies.shift();
    return typeof reply === 'function' ? reply() : Response.json(reply);
  }) as typeof fetch);
  return { client, calls };
}

test('logs in once, then generates with the documented query, headers and plain JSON', async () => {
  const { client, calls } = setup([ok, issued]);
  await Promise.all([client.ready(OWN), client.ready(OWN)]);
  const r = await client.generate({ supplyType: 'O', fromGstin: OWN, toGstin: 'URP', docNo: 'INV-1' });
  assert.deepEqual([r.ewbNumber, r.ewbDate.toISOString(), r.validUntil!.toISOString()], ['123456789012', '2026-12-14T05:47:00.000Z', '2026-12-15T18:29:00.000Z']);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url.origin + calls[0].url.pathname, 'https://staging.perione.in/ewaybillapi/v1.03/authenticate');
  assert.deepEqual(Object.fromEntries(calls[0].url.searchParams), { email: 'erp@example.com', username: 'fixture-user', password: 'fixture-password' });
  assert.equal(calls[1].url.pathname, '/ewaybillapi/v1.03/ewayapi/genewaybill');
  assert.equal(calls[1].init.method, 'POST');
  for (const [k, v] of Object.entries({ ip_address: '203.0.113.10', client_id: 'fixture-client', client_secret: 'fixture-secret', gstin: env.PERIONE_GSTIN })) assert.equal(calls[1].init.headers[k], v);
  assert.equal(JSON.parse(calls[1].init.body).fromGstin, env.PERIONE_GSTIN, 'the sandbox GSTIN stands in');
});

test('production uses its own host and only the exact taxpayer GSTIN, unchanged', async () => {
  const { client, calls } = setup([ok, issued], { PERIONE_ENV: 'production' });
  assert.throws(() => client.assertConfigured(OWN), /another GSTIN/);
  await client.ready(env.PERIONE_GSTIN);
  await client.generate({ supplyType: 'O', fromGstin: env.PERIONE_GSTIN });
  assert.equal(calls[0].url.origin, 'https://api.perione.in');
  assert.deepEqual([client.id, client.testMode], ['PERIONE_PRODUCTION', false]);
});

test('sandbox GSTIN of another state, bad environment and missing settings are refused before any call', () => {
  assert.throws(() => setup([]).client.assertConfigured('29BBBBB0000B1Z5'), /state 29/);
  assert.match(setup([], { PERIONE_ENV: 'live' }).client.configurationMessage(), /PERIONE_ENV/);
  const message = setup([], { PERIONE_EWAY_PASSWORD: '' }).client.configurationMessage();
  assert.match(message, /PERIONE_EWAY_PASSWORD/);
  assert.ok(!message.includes('fixture'));
});

test('an expired session logs in again and resends once', async () => {
  const expired = () => Response.json({ message: 'Invalid or inactive token' }, { status: 401 });
  const { client, calls } = setup([ok, expired, ok, issued]);
  assert.equal((await client.generate({})).ewbNumber, '123456789012');
  assert.equal(calls.length, 4);
  const again = setup([ok, expired, ok, expired]);
  await assert.rejects(again.client.generate({}), (e: any) => e.kind === 'SESSION');
  assert.equal(again.calls.length, 4);
});

test('timeouts, server errors and unconfirmed replies are uncertain and never resent', async () => {
  for (const reply of [() => { throw new Error('fixture-password'); }, () => new Response('<html>', { status: 502 }), ok, { status_cd: '1', data: { ewayBillNo: 'ABC' } }]) {
    const { client, calls } = setup([ok, reply]);
    await assert.rejects(client.generate({}), (e: any) => e instanceof PerioneError && e.uncertain && !e.message.includes('fixture'));
    assert.equal(calls.length, 2);
  }
});

test('provider errors are described, redacted and classified', async () => {
  const reject = async (body: unknown) => { const { client } = setup([ok, body]); return client.generate({}).then(() => assert.fail(), e => e as PerioneError); };
  const coded = await reject({ status: '0', error: { errorCodes: '212,' } });
  assert.deepEqual([coded.message, coded.uncertain], ['Invalid Consignee GSTIN (code 212)', false]);
  assert.equal((await reject({ status_cd: '0', error: { error_cd: '604', message: 'x' } })).uncertain, true);
  assert.equal((await reject({ error: 'Bad fixture-secret' })).message, 'Bad [REDACTED]');
  assert.equal((await reject({ status: '0', error: { errorCodes: '325' } })).kind, 'NOT_FOUND');
  const login = setup([() => Response.json({ error: 'Unauthorized: Invalid email' }, { status: 401 })]);
  await assert.rejects(login.client.ready(OWN), (e: any) => /login failed: .*Invalid email/.test(e.message) && !e.uncertain);
});

// Replies below are the shapes the Perione sandbox really returns.
test('lookup by document ignores a cancelled bill, and reads the nested error codes', async () => {
  const listed = { data: { ewayBillNo: 131013006591, ewayBillDate: '15/12/2026 03:53:00 PM', validUpto: '16/12/2026 23:59:59 ', alert: null }, status_cd: '1' };
  const details = (status: string) => ({ data: { ewbNo: 131013006591, status, validUpto: '16/12/2026 11:59:00 PM' }, status_cd: '1' });
  assert.equal((await setup([ok, listed, details('ACT')]).client.reconcile('INV', 'INV-1')).ewbNumber, '131013006591');
  await assert.rejects(setup([ok, listed, details('CNL')]).client.reconcile('INV', 'INV-1'), (e: any) => e.kind === 'NOT_FOUND' && /cancelled/.test(e.message));
  const rejected = { status_cd: '0', error: { message: '{"errorCodes":"283,216,"}', errorCodes: { errorCodes: '283,216,' }, error_cd: '0' } };
  await assert.rejects(setup([ok, rejected]).client.generate({}), /6 digit HSN.*\(code 283\); Invalid HSN Code\s*\(code 216\)/);
});

test('vehicle, extension, cancellation and details use the documented fields', async () => {
  const { client, calls } = setup([ok,
    { status_cd: '1', data: { vehUpdDate: '14/12/2026 01:00:00 PM', validUpto: '16/12/2026 11:59:00 PM' } },
    { status_cd: '1', data: { ewayBillNo: 123456789012, validUpto: '17/12/2026 11:59:00 PM' } },
    { status_cd: '1', data: { ewayBillNo: 123456789012, cancelDate: '14/12/2026 02:00:00 PM' } },
    { status_cd: '1', data: { ewbNo: 123456789012, status: 'CNL', validUpto: '' } },
    { surprise: true }]);
  const move = { ewbNumber: '123456789012', transMode: '1', vehicleNo: 'TN01AB1234', transDocNo: null, transDocDate: null, fromPlace: 'Chennai', fromStateCode: 33, reasonCode: '1', remarks: 'Break down' };
  assert.equal((await client.lifecycle.updateVehicle(move)).validUntil!.toISOString(), '2026-12-16T18:29:00.000Z');
  await client.lifecycle.extend({ ...move, remainingKm: 50, fromPincode: '600001' });
  await client.lifecycle.cancel({ ewbNumber: '123456789012', reasonCode: '2', remarks: 'Order Cancelled' });
  assert.deepEqual(await client.lifecycle.details('123456789012'), { cancelled: true, validUntil: null });
  await assert.rejects(client.lifecycle.cancel({ ewbNumber: '123456789012', reasonCode: '2', remarks: '' }), (e: any) => e.uncertain);
  const body = (i: number) => JSON.parse(calls[i].init.body);
  assert.deepEqual(body(1), { ewbNo: 123456789012, vehicleNo: 'TN01AB1234', fromPlace: 'Chennai', fromState: 33, transDocNo: '', transDocDate: '', transMode: '1', reasonCode: '1', reasonRem: 'Break down' });
  assert.deepEqual([body(2).remainingDistance, body(2).extnRsnCode, body(2).fromPincode, body(2).consignmentStatus], [50, 1, 600001, 'M']);
  assert.deepEqual(body(3), { ewbNo: 123456789012, cancelRsnCode: 2, cancelRmrk: 'Order Cancelled' });
});

test('provider selection', () => {
  const pick = (e: any) => ewbGateway(e).label;
  assert.equal(pick({ PERIONE_CLIENT_ID: 'x' }), 'Perione');
  assert.equal(pick({}), 'Fynamics staging');
  assert.equal(pick({ PERIONE_CLIENT_ID: 'x', EWAY_BILL_PROVIDER: 'fynamics' }), 'Fynamics staging');
  assert.throws(() => pick({ EWAY_BILL_PROVIDER: 'other' }), /PERIONE or FYNAMICS/);
});
