import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, ensureHq, createFranchise, createUser, tokenFor, startServer, call, uid } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';

requireTestDatabase();
console.log = () => {};

let srv: { base: string; close: () => Promise<void> };
let sa: any, fa: any, customer: any, vendor: any;

before(async () => {
  await ensureHq();
  const franchise = await createFranchise('Routes');
  sa = await createUser('SUPER_ADMIN', null);
  fa = await createUser('FRANCHISE_ADMIN', franchise.id);
  customer = await prisma.customer.create({ data: { name: `Customer ${uid()}`, phone: uid(), franchiseId: franchise.id } });
  vendor = await prisma.vendor.create({ data: { name: `Vendor ${uid()}`, contact: '0', status: 'ACTIVE' } });
  srv = await startServer();
});

after(async () => { await srv?.close(); });

const api = (method: string, path: string, body?: any, user: any = sa) => call(srv.base, method, path, tokenFor(user), body);
const rfq = (status: 'OPEN' | 'CLOSED' | 'CANCELLED' = 'OPEN') => prisma.requestForQuotation.create({
  data: { rfqNumber: `RFQ-TEST-${uid()}`, status }
});
const quoteBody = (vendorId = vendor.id) => ({
  vendorId,
  validUntil: new Date(Date.now() + 864e5).toISOString(),
  notes: 'Submitted from the RFQ screen',
  items: [
    { itemName: 'Flour', quantity: 2, unit: 'KG', quotedRate: 12.5 },
    { itemName: 'Salt', quantity: 3, unit: 'KG', quotedRate: 0, notes: 'Sample' },
  ]
});
const estimate = (status: 'DRAFT' | 'SENT' = 'DRAFT') => prisma.quotation.create({
  data: {
    quotationNumber: `EST-TEST-${uid()}`,
    customerId: customer.id,
    customerName: customer.name,
    createdBy: fa.id,
    status,
    subTotal: 25,
    taxAmount: 0,
    totalAmount: 25,
    items: { create: [{ productName: 'Service', quantity: 1, unit: 'PC', rate: 25, totalAmount: 25 }] }
  }
});

test('FLW-06: an active vendor can quote once on an OPEN RFQ and the server calculates the total', async () => {
  const request = await rfq();
  const replies = await Promise.all([
    api('POST', `/api/purchase/rfqs/${request.id}/quotations`, quoteBody()),
    api('POST', `/api/purchase/rfqs/${request.id}/quotations`, quoteBody()),
  ]);
  assert.deepEqual(replies.map(r => r.status).sort(), [201, 409], JSON.stringify(replies.map(r => r.body)));
  const created = replies.find(r => r.status === 201)!.body;
  assert.equal(created.totalAmount, 25);
  assert.equal(created.items.length, 2);
  assert.equal(await prisma.vendorQuotation.count({ where: { rfqId: request.id, vendorId: vendor.id } }), 1);

  const detail = await api('GET', `/api/purchase/rfqs/${request.id}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.quotations[0].vendor.id, vendor.id);
  assert.equal(detail.body.quotations[0].items.length, 2);
});

test('FLW-06: quotation route rejects invalid lines, closed RFQs, inactive vendors and non-super-admins', async () => {
  const open = await rfq();
  const bad = await api('POST', `/api/purchase/rfqs/${open.id}/quotations`, {
    ...quoteBody(), items: [{ itemName: 'Flour', quantity: 0, unit: 'KG', quotedRate: -1 }]
  });
  assert.equal(bad.status, 400, JSON.stringify(bad.body));

  const closed = await rfq('CLOSED');
  assert.equal((await api('POST', `/api/purchase/rfqs/${closed.id}/quotations`, quoteBody())).status, 409);

  const inactive = await prisma.vendor.create({ data: { name: `Inactive ${uid()}`, contact: '0', status: 'INACTIVE' } });
  assert.equal((await api('POST', `/api/purchase/rfqs/${open.id}/quotations`, quoteBody(inactive.id))).status, 409);
  assert.equal((await api('POST', `/api/purchase/rfqs/${open.id}/quotations`, quoteBody(), fa)).status, 403);
});

test('FLW-07: a branch admin can delete its DRAFT estimate and the deletion is audited', async () => {
  const draft = await estimate();
  const response = await api('DELETE', `/api/sales/quotations/${draft.id}`, undefined, fa);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(await prisma.quotation.findUnique({ where: { id: draft.id } }), null);
  assert.equal(await prisma.quotationItem.count({ where: { quotationId: draft.id } }), 0);
  const audit = await prisma.auditLog.findFirst({ where: { module: 'SALES_QUOTATION', action: 'DELETED', recordId: draft.id } });
  assert.equal(audit?.performedBy, fa.id);
});

test('FLW-07: non-drafts cannot be deleted and concurrent deletes are safe', async () => {
  const sent = await estimate('SENT');
  assert.equal((await api('DELETE', `/api/sales/quotations/${sent.id}`, undefined, fa)).status, 409);
  assert.ok(await prisma.quotation.findUnique({ where: { id: sent.id } }));

  const previouslyConverted = await estimate();
  await prisma.quotation.update({ where: { id: previouslyConverted.id }, data: { convertedOrderId: `former-${uid()}` } });
  assert.equal((await api('DELETE', `/api/sales/quotations/${previouslyConverted.id}`, undefined, fa)).status, 409);

  const draft = await estimate();
  const replies = await Promise.all([
    api('DELETE', `/api/sales/quotations/${draft.id}`, undefined, fa),
    api('DELETE', `/api/sales/quotations/${draft.id}`, undefined, fa),
  ]);
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 404], JSON.stringify(replies.map(r => r.body)));
  assert.equal(await prisma.auditLog.count({ where: { module: 'SALES_QUOTATION', action: 'DELETED', recordId: draft.id } }), 1);
});
