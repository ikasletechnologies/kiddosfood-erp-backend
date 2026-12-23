import { orderItem, totalCharge } from '../../../modules/shipping/provider';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ShiprocketClient, ProviderError } from '../../../modules/shipping/shiprocket.client';
import { ist, mapped, advances, finals } from '../../../modules/shipping/status-map';
import { delivery, parcel, packing, suggestion } from '../../../modules/shipping/validation';
const env = { SHIPROCKET_EMAIL: 'private@example.com', SHIPROCKET_PASSWORD: 'hidden', SHIPROCKET_TIMEOUT_MS: '15' };
test('cache login, renew on 401 once, redact credentials', async () => {
  let logins = 0,
    calls = 0;
  const client = new ShiprocketClient(env, async (url, o) => {
    if (String(url).endsWith('/auth/login')) {
      assert.deepEqual(JSON.parse(String(o?.body)), { email: env.SHIPROCKET_EMAIL, password: 'hidden' });
      return Response.json({ token: 'secret' + ++logins });
    }
    assert.equal(o?.headers?.['Authorization'], 'Bearer secret' + logins);
    return ++calls === 1 ? Response.json({ ok: true }) : Response.json(env, { status: 401 });
  });
  assert.ok((await client.request('/test')).ok);
  await assert.rejects(
    client.request('/test'),
    (e) => e instanceof ProviderError && !/hidden|secret|private/.test(e.message)
  );
  assert.deepEqual([logins, calls], [2, 3]);
});
test('timeouts, server errors and malformed successes are uncertain', async () => {
  for (const response of [null, new Response('bad'), new Response('private', { status: 503 })]) {
    const client = new ShiprocketClient(env, async (url, o) => {
      if (String(url).endsWith('/auth/login')) return Response.json({ token: 'topsecret' });
      if (response) return response;
      return new Promise<Response>((_, reject) => {
        const timer = setTimeout(() => reject(new Error('late')), 1000);
        o?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new Error('hidden'));
        });
      });
    });
    await assert.rejects(
      client.request('/awb', {}),
      (e) => e instanceof ProviderError && e.uncertain && !/hidden|private|topsecret/.test(e.message)
    );
  }
});
test('HTTP 200 can be a definite refusal', async () => {
  for (const flag of [
    { awb_assign_status: 0 },
    { label_created: 0 },
    { pickup_status: 0 },
    { status: 400 },
    { success: false }
  ]) {
    const c = new ShiprocketClient(env, async (url) =>
      Response.json(String(url).endsWith('/auth/login') ? { token: 'token' } : { ...flag, message: 'hidden' })
    );
    await assert.rejects(
      c.request('/test'),
      (e) => e instanceof ProviderError && !e.uncertain && !e.message.includes('hidden')
    );
  }
});
test('IST ordering, unknowns, partial and terminal events', () => {
  const time = ist('2026-12-23 15:00:00');
  assert.equal(time.toISOString(), '2026-12-23T09:30:00.000Z');
  assert.equal(mapped(23), 'IN_TRANSIT');
  assert.equal(mapped(14), 'RTO_DELIVERED');
  assert.equal(mapped(99), undefined);
  const row = { status: 'IN_TRANSIT', statusAt: time };
  assert.ok(advances(row, mapped(17), time));
  assert.ok(!advances(row, mapped(42), time));
  assert.ok(!advances(row, mapped(7), new Date(+time - 1)));
  for (const status of finals) assert.ok(!advances({ status, statusAt: time }, mapped(7), new Date(+time + 1)));
});
test('packed items, missing sizes and suggestions', () => {
  const item = { productId: 'a', name: 'Tea', quantity: 1, weightGrams: 100, lengthCm: 5, breadthCm: 6, heightCm: 2 };
  const box = parcel.parse(item);
  assert.deepEqual(packing([item]).parcel, box);
  assert.deepEqual(packing([item, { ...item, quantity: 2, lengthCm: 7 }]).parcel, {
    ...box,
    weightGrams: 300,
    heightCm: 6,
    lengthCm: 7
  });
  assert.deepEqual(packing([{ name: 'Tea', productId: 'a' }]), {
    missingSizes: [{ name: 'Tea', productId: 'a' }],
    parcel: null
  });
  assert.throws(() => parcel.parse({ ...box, heightCm: 0.4 }));
  assert.deepEqual(['ABC500G', '1KG', 'Tea 250 ml', '1kg tea'].map(suggestion), [500, 1000, 250, null]);
});
test('normalize Indian addresses and reject incomplete fields', () => {
  const a = {
    name: 'Buyer',
    address: '10, Market Street',
    city: 'Chennai',
    state: 'Tamil Nadu',
    phone: '+919876543210',
    email: 'buyer@example.com',
    pincode: '600001'
  };
  for (const phone of [a.phone, '09876543210']) assert.equal(delivery.parse({ ...a, phone }).phone, '9876543210');
  for (const bad of [
    { address: 'short' },
    { address: 'a'.repeat(191) },
    { state: '' },
    { phone: '123' },
    { city: '' },
    { pincode: '012345' }
  ])
    assert.throws(() => delivery.parse({ ...a, ...bad }));
});
test('an already assigned response requires reconciliation', async () => {
  const client = new ShiprocketClient(env, async (url) =>
    Response.json(
      String(url).endsWith('/auth/login')
        ? { token: 'token' }
        : { awb_assign_status: 0, message: 'AWB is already assigned with awb - 98765' }
    )
  );
  await assert.rejects(client.request('/courier/assign/awb', {}), (e) => e instanceof ProviderError && e.uncertain);
});

test('serviceability returns an empty list when no courier covers the PIN', async () => {
  const client = new ShiprocketClient(env, async (url) =>
    Response.json(String(url).endsWith('/auth/login') ? { token: 'token' } : { status: 404 })
  );
  const response = await client.request('/courier/serviceability/?pickup_postcode=600001');
  assert.deepEqual(response.data.available_courier_companies, []);
});

function clientFor(response: Response) {
  return new ShiprocketClient(env, async (url) =>
    String(url).endsWith('/auth/login') ? Response.json({ token: 'opaqueSession' }) : response
  );
}

test('provider errors retain field details and redact all credentials before truncating', async () => {
  const errors = { order: ['Order id does not exist', env.SHIPROCKET_EMAIL, 'hidden opaqueSession', 'x'.repeat(350)] };
  await assert.rejects(clientFor(Response.json({ errors }, { status: 422 })).request('/orders/cancel', {}), (e) => {
    assert.ok(e instanceof ProviderError && !e.uncertain);
    assert.match(e.message, /Order id does not exist/);
    assert.doesNotMatch(e.message, /hidden|opaqueSession|private/);
    assert.equal(e.message.length, 300);
    return true;
  });
});
test('duplicate AWB on a client error is uncertain', async () => {
  const client = clientFor(Response.json({ error: 'AWB has already been assigned' }, { status: 400 }));
  await assert.rejects(client.request('/courier/assign/awb', {}), (e) => e instanceof ProviderError && e.uncertain);
});
test('empty cancellation is accepted and pickup queue is a success', async () => {
  for (const route of ['/orders/cancel', '/orders/cancel/shipment/awbs'])
    assert.ok((await clientFor(new Response(null, { status: 204 })).request(route, {})).accepted);
  const queued = clientFor(Response.json({ pickup_status: 0, message: 'Already in Pickup Queue' }, { status: 400 }));
  assert.ok((await queued.request('/courier/generate/pickup', {})).queued);
});
test('old assignment cannot undo scheduled pickup even without a status timestamp', () => {
  for (const statusAt of [null, new Date(2000)])
    assert.equal(advances({ status: 'PICKUP_SCHEDULED', statusAt }, 'AWB_ASSIGNED', new Date(1000)), false);
});
test('fractional quantities use one unit with the full line price', () => {
  const tea = { name: 'Tea', sku: 'X'.repeat(60), quantity: 2.5, unit: 'KG', rate: 30 };
  assert.deepEqual(orderItem(tea), { name: 'Tea (2.5 KG)', units: 1, sku: 'X'.repeat(50), selling_price: 75 });
  assert.equal(orderItem({ ...tea, name: 'T'.repeat(210) }).name.length, 200);
  assert.equal(orderItem({ ...tea, quantity: 2 }).units, 2);
});
test('nested AWB refusal explains the courier issue without allowing a duplicate charge', async () => {
  for (const [message, uncertain] of [
    ['Wallet balance too low', false],
    ['AWB is already assigned', true]
  ] as const) {
    const client = clientFor(
      Response.json({ awb_assign_status: 0, response: { data: { awb_assign_error: message } } })
    );
    await assert.rejects(
      client.request('/courier/assign/awb', {}),
      (e) => e instanceof ProviderError && e.message === message && e.uncertain === uncertain
    );
  }
});
test('the shown courier charge includes the coverage and WhatsApp fees', () => {
  // Figures of the first live parcel: 1000.00 - 919.38 left the wallet for a quoted rate of 55.72.
  assert.deepEqual(totalCharge({ rate: 55.72, coverage_charges: 19, whatsapp_charges: 5 }), { extras: 24.9, rate: 80.62 });
  assert.deepEqual(totalCharge({ rate: '51' }), { extras: 0, rate: 51 });
});
