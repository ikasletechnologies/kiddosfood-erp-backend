// One GST return per GSTIN: HQ's returns never hold a branch's documents and
// the other way round, and HQ's bill to a branch is output for HQ and input
// credit for that branch.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, ensureHq, createFranchise, createUser, tokenFor, startServer, call, uid } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';

requireTestDatabase();
console.log = () => {};

let srv: { base: string; close: () => Promise<void> };
let sa: any, hq: any, A: any, B: any, faA: any, faB: any, product: any;
const HQ_GSTIN = '33AAAAA0000A1Z5', A_GSTIN = '32AAAAA0000A1Z7', B_GSTIN = '33BBBBB0000B1Z5';
const api = (method: string, url: string, user: any, body?: any) => call(srv.base, method, url, tokenFor(user), body);
const ok = (res: any, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const docs: Record<string, { sale: string; bill: string; debit: string; credit: string }> = {};
let toA: string, toB: string, noteToA: string;

// Every amount is different, so a leak shows up in the totals.
async function trade(key: 'hq' | 'A' | 'B', franchiseId: string, state: string, tax: { sale: number; bill: number; debit: number; credit: number }) {
  const owner = key === 'hq' ? null : franchiseId;
  const customer = await prisma.customer.create({ data: { name: `Cust ${key}`, phone: uid(), franchiseId } as any });
  const vendor = await prisma.vendor.create({ data: { name: `Vendor ${key}`, contact: '9', franchiseId: owner, state } });
  const sale = await sell({ franchiseId, customerId: customer.id, partyType: 'CUSTOMER' }, tax.sale, state);
  const po = await prisma.procurementOrder.create({ data: { vendorId: vendor.id, franchiseId: key === 'hq' ? null : franchiseId, poNumber: `PO-${uid()}`, totalAmount: 1, status: 'RECEIVED' } as any });
  const bill = await prisma.vendorInvoice.create({ data: { vendorId: vendor.id, poId: po.id, invoiceNumber: `BILL-${key}-${uid()}`, amount: tax.bill * 21, subtotal: tax.bill * 20, taxAmount: tax.bill, cgst: tax.bill / 2, sgst: tax.bill / 2, igst: 0, status: 'PENDING', billDate: new Date() } });
  const debit = await prisma.purchaseReturn.create({ data: { returnNumber: `PR-${key}-${uid()}`, vendorId: vendor.id, procurementOrderId: key === 'A' ? null : po.id, reason: 'x', status: 'COMPLETED', refundAmount: tax.debit * 20, taxableValue: tax.debit * 20, taxAmount: tax.debit, cgst: tax.debit / 2, sgst: tax.debit / 2, igst: 0 } as any });
  // The register leaves franchiseId empty on a customer's return.
  const credit = await prisma.returnOrder.create({ data: { returnNumber: `RET-${key}-${uid()}`, posOrderId: sale.id, customerId: customer.id, reason: 'x', status: 'APPROVED', refundAmount: tax.credit * 21, taxableValue: tax.credit * 20, taxAmount: tax.credit, cgst: tax.credit / 2, sgst: tax.credit / 2, igst: 0 } as any });
  docs[key] = { sale: sale.invoiceNum!, bill: bill.invoiceNumber, debit: debit.returnNumber, credit: credit.returnNumber };
}
const sell = (who: any, taxAmount: number, stateOfSupply: string) => prisma.order.create({ data: {
  invoiceNum: `INV-${uid()}`, orderType: 'TAX_INVOICE', status: 'PENDING', subTotal: taxAmount * 20, taxAmount, totalAmount: taxAmount * 21, paymentStatus: 'UNPAID', paymentType: 'CREDIT', stateOfSupply, ...who,
  orderItems: { create: [{ productId: product.id, quantity: taxAmount, price: 20, taxAmount, unit: 'PC' }] },
} as any });

before(async () => {
  hq = await ensureHq();
  sa = await createUser('SUPER_ADMIN', null);
  A = await createFranchise('FR-A');
  B = await createFranchise('FR-B');
  faA = await createUser('FRANCHISE_ADMIN', A.id);
  faB = await createUser('FRANCHISE_ADMIN', B.id);
  srv = await startServer();
  ok(await api('PATCH', '/api/settings/company', sa, { name: 'HQ Foods', gstin: HQ_GSTIN, state: 'Tamil Nadu' }));
  ok(await api('PATCH', `/api/franchise/${A.id}`, sa, { gstNumber: A_GSTIN }));
  ok(await api('PATCH', `/api/franchise/${B.id}`, sa, { gstNumber: B_GSTIN }));
  product = await prisma.product.create({ data: { name: `Pack ${uid()}`, sku: `FG-${uid().toUpperCase()}`, basePrice: 20, taxPercent: 5, hsnCode: '19059090', productType: 'FINISHED_GOOD', category: 'FINISHED_GOOD' } });
  await trade('hq', hq.id, 'Tamil Nadu', { sale: 1000, bill: 400, debit: 40, credit: 100 });
  await trade('A', A.id, 'Kerala', { sale: 50, bill: 20, debit: 2, credit: 4 });
  await trade('B', B.id, 'Tamil Nadu', { sale: 70, bill: 30, debit: 6, credit: 8 });
  const a = await sell({ franchiseId: hq.id, partyType: 'FRANCHISE', partyId: A.id, customerName: A.name }, 10, 'Kerala');
  const b = await sell({ franchiseId: hq.id, partyType: 'FRANCHISE', partyId: B.id, customerName: B.name }, 16, 'Tamil Nadu');
  [toA, toB] = [a.invoiceNum!, b.invoiceNum!];
  // A sends some back: HQ's credit note carries the branch as its party.
  noteToA = (await prisma.returnOrder.create({ data: { returnNumber: `RET-toA-${uid()}`, posOrderId: a.id, franchiseId: A.id, reason: 'x', status: 'APPROVED', refundAmount: 21, taxableValue: 20, taxAmount: 1, cgst: 0, sgst: 0, igst: 1 } as any })).returnNumber;
});
after(async () => { await srv?.close(); });

const names = (rows: any[], key: string) => rows.map(r => r[key]).sort();

test('1. GSTR-1 holds only the documents of its own GSTIN', async () => {
  const expected: Array<[any, string, string[], string[], number]> = [
    [sa, '', [docs.hq.sale, toA, toB], [docs.hq.credit, noteToA], 1000 + 10 + 16 - 100 - 1],
    [sa, `?franchiseId=${hq.id}`, [docs.hq.sale, toA, toB], [docs.hq.credit, noteToA], 925],
    [sa, `?franchiseId=${A.id}`, [docs.A.sale], [docs.A.credit], 46],
    [faA, '', [docs.A.sale], [docs.A.credit], 46],
    [faA, `?franchiseId=${B.id}`, [docs.A.sale], [docs.A.credit], 46],
    [faA, '?franchiseId=all', [docs.A.sale], [docs.A.credit], 46],
    [faB, '?franchiseId=hq', [docs.B.sale], [docs.B.credit], 62],
  ];
  for (const [user, q, sales, notes, tax] of expected) {
    const r = ok(await api('GET', `/api/reports/gstr1${q}`, user));
    assert.deepEqual(names(r.sale, 'invoiceNo'), [...sales].sort(), q);
    assert.deepEqual(names(r.creditNotes, 'invoiceNo'), [...notes].sort(), q);
    assert.equal(r.totalOutputGST, tax, q);
  }
  // HQ's bill to the branch is a B2B supply to the branch's GSTIN, inter-state here.
  const row = ok(await api('GET', '/api/reports/gstr1', sa)).sale.find((x: any) => x.invoiceNo === toA);
  assert.deepEqual([row.partyName, row.gstin, row.b2bType, row.igst, row.cgst], [A.name, A_GSTIN, 'B2B', 10, 0]);
});

test('2. GSTR-2 / input credit: own vendors\' bills plus HQ\'s bills to the branch', async () => {
  const get = async (user: any, q = '') => ok(await api('GET', `/api/reports/gstr2${q}`, user));
  const h = await get(sa);
  assert.deepEqual([names(h.data, 'invoiceNumber'), names(h.debitNotes, 'returnNumber'), h.totalInputGST], [[docs.hq.bill], [docs.hq.debit], 360]);
  for (const r of [await get(faA), await get(sa, `?franchiseId=${A.id}`)]) {
    assert.deepEqual(names(r.data, 'invoiceNumber'), [docs.A.bill, toA].sort());
    assert.deepEqual(names(r.debitNotes, 'returnNumber'), [docs.A.debit, noteToA].sort());
    assert.equal(r.totalInputGST, 20 + 10 - 2 - 1);
    const fromHq = r.data.find((x: any) => x.invoiceNumber === toA);
    assert.deepEqual([fromHq.vendorName, fromHq.vendorGstin, fromHq.igst, fromHq.eligibleItc], ['HQ Foods', HQ_GSTIN, 10, 10]);
  }
  const b = await get(faB);
  assert.deepEqual([names(b.data, 'invoiceNumber'), b.totalInputGST], [[docs.B.bill, toB].sort(), 30 + 16 - 6]);
  assert.deepEqual([b.data.find((x: any) => x.invoiceNumber === toB).cgst, b.data.find((x: any) => x.invoiceNumber === toB).igst], [8, 0]);
});

test('3. GSTR-3B, GSTR-9 and the GST summary agree with GSTR-1 and GSTR-2', async () => {
  for (const [user, output, input] of [[sa, 925, 360], [faA, 46, 27], [faB, 62, 40]] as Array<[any, number, number]>) {
    const b3 = ok(await api('GET', '/api/reports/gstr3b', user)).summary;
    assert.deepEqual([b3.totalOutputTax, b3.totalInputTax], [output, input]);
    const g9 = ok(await api('GET', '/api/reports/gstr9', user)).summary;
    assert.deepEqual([g9.totalOutputTax, g9.totalInputTax], [output, input]);
    const s = ok(await api('GET', '/api/reports/gst', user));
    assert.deepEqual([s.totalTaxIn, s.totalTaxOut], [output, input]);
  }
  // B2B in GSTR-9: HQ's bills to its branches.
  const g9 = ok(await api('GET', '/api/reports/gstr9', sa)).outwardSupplies;
  assert.equal(g9.find((r: any) => r.category === 'B2B Sales').taxableValue, 520);
  // Only supplies to unregistered buyers go in 3B's inter-state table.
  assert.deepEqual(ok(await api('GET', '/api/reports/gstr3b', sa)).interStateSupplies, []);
});

test('4. HSN summary and rate-wise report per GSTIN', async () => {
  for (const [user, taxable, purchases] of [[sa, 1026 * 20, 400 * 20], [faA, 1000, 600], [faB, 1400, 920]] as Array<[any, number, number]>) {
    const hsn = ok(await api('GET', '/api/reports/hsn-summary', user));
    assert.equal(hsn.reduce((s: number, r: any) => s + r.taxableValue, 0), taxable);
    const rate = ok(await api('GET', '/api/reports/gst-rate', user));
    const rows = rate.data ?? rate;
    assert.deepEqual([rows[0].taxableSaleAmount, rows[0].taxablePurchaseAmount], [taxable, purchases]);
  }
});

test('5. the consolidated view is marked as not a return, and is HQ\'s only', async () => {
  const list = ok(await api('GET', '/api/reports/gst-registrations', sa));
  const by = (id: string) => list.find((r: any) => r.franchiseId === id);
  assert.deepEqual([by('hq').gstin, by('hq').statutory], [HQ_GSTIN, true]);
  // Same PAN, other state: distinct persons. Other PAN: another legal entity.
  assert.deepEqual([by(A.id).hqSupply, by(B.id).hqSupply], ['DISTINCT_PERSON', 'SEPARATE_ENTITY']);
  assert.equal(by('all').statutory, false);
  assert.match(by('all').note, /not a GST return/i);
  assert.deepEqual(ok(await api('GET', '/api/reports/gst-registrations', faA)).map((r: any) => r.franchiseId), [A.id]);
  const all = ok(await api('GET', '/api/reports/gstr3b?franchiseId=all', sa)).summary;
  assert.deepEqual([all.totalOutputTax, all.totalInputTax], [925 + 46 + 62, 360 + 27 + 40]);
});

test('6. one GSTIN, one registration', async () => {
  for (const gstNumber of [HQ_GSTIN, B_GSTIN, B_GSTIN.toLowerCase()]) assert.equal((await api('PATCH', `/api/franchise/${A.id}`, sa, { gstNumber })).status, 400, gstNumber);
  ok(await api('PATCH', `/api/franchise/${A.id}`, sa, { gstNumber: A_GSTIN }));
  assert.equal((await api('PATCH', '/api/settings/company', sa, { name: 'HQ Foods', gstin: A_GSTIN, state: 'Tamil Nadu' })).status, 400);
  const made = await api('POST', '/api/franchise', sa, { name: `Br ${uid()}`, location: 'Kochi', ownerName: 'O', contactNum: '9876500001', gstNumber: A_GSTIN, adminUser: { email: `${uid()}@t.local`, password: 'Passw0rd!x' } });
  assert.equal(made.status, 400, JSON.stringify(made.body));
});

test('7. party reports show a branch its own vendors and money only', async () => {
  for (const [user, own, others] of [[faA, 'Vendor A', ['Vendor B', 'Vendor hq']], [faB, 'Vendor B', ['Vendor A', 'Vendor hq']]] as Array<[any, string, string[]]>) {
    for (const url of ['/api/reports/party-ledger', '/api/reports/party-statement', '/api/reports/purchases', '/api/reports/party-by-item', '/api/reports/sale-purchase-by-party', '/api/reports/gstr2']) {
      const text = JSON.stringify(ok(await api('GET', url, user)));
      for (const other of others) assert.ok(!text.includes(other), `${url} shows ${other}`);
      if (url !== '/api/reports/party-by-item') assert.ok(text.includes(own), `${url} misses ${own}`);
    }
  }
});
