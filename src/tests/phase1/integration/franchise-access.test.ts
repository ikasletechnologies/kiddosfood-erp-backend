// A franchise login sees and changes its own franchise only. Every GET route a
// franchise admin may open is called, looking for another franchise's data.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { requireTestDatabase, ensureHq, createFranchise, createUser, createAccount, tokenFor, startServer, call, uid } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';

requireTestDatabase();
// The sweep calls every route; their logging overruns the test runner's pipe.
console.log = () => {};

let srv: { base: string; close: () => Promise<void> };
// Purchase costs no other figure in the database looks like.
const HQ_COST = 41.3717, THEIR_COST = 43.9131;
let hq: any, sa: any, A: any, B: any, faA: any, faB: any, own: any, foreign: any, hqOnly: any;
const api = (method: string, url: string, user: any, body?: any) => call(srv.base, method, url, tokenFor(user), body);
const ok = (res: any, status = 200) => { assert.equal(res.status, status, JSON.stringify(res.body)); return res.body; };

/** One of everything a franchise owns, each carrying `mark` in a visible field. */
async function furnish(franchiseId: string, admin: any, mark: string, cost = 40) {
  const account = await createAccount(franchiseId, 50000);
  await prisma.account.update({ where: { id: account.id }, data: { name: `Cash ${mark}` } });
  const phone = () => `9${Math.floor(1e8 + Math.random() * 9e8)}`;
  const customer = await prisma.customer.create({ data: { name: `Cust ${mark}`, phone: phone(), franchiseId } });
  const dealer = await prisma.dealer.create({ data: { name: `Dealer ${mark}`, phone: phone(), franchiseId } });
  // The product catalogue is shared, so its names carry no mark.
  const sku = `FG-${uid().toUpperCase()}-1KG`;
  const item = await prisma.inventoryItem.create({ data: { name: `Pack ${sku}`, sku, category: 'FINISHED_GOOD', unit: 'PC', currentStock: 50, franchiseId, customerPrice: 100, dealerPrice: 90, gstRate: 5, costPrice: cost, expiryDate: new Date(Date.now() + 5 * 864e5) } as any });
  const batch = await prisma.inventoryBatch.create({ data: { inventoryItemId: item.id, batchNumber: `LOT-${mark}`, initialQty: 50, currentQty: 50, unitCost: cost, expDate: new Date(Date.now() + 5 * 864e5) } });
  await prisma.stockMovement.create({ data: { itemId: item.id, movementType: 'PURCHASE_IN', quantity: 50, baseQty: 50, batchId: batch.id, unitCost: cost, note: `Stock ${mark}`, createdBy: admin.id } });
  const product = await prisma.product.create({ data: { name: item.name, sku, basePrice: 100, taxPercent: 5, productType: 'FINISHED_GOOD', category: 'FINISHED_GOOD' } });
  const order = async (party: any, n: string) => prisma.order.create({ data: {
    invoiceNum: `INV-${mark}-${n}`, franchiseId, customerName: `Buyer ${mark}`, status: 'COMPLETED', orderType: 'DINE_IN', subTotal: 100, taxAmount: 5, discountAmount: 0, totalAmount: 105, paymentStatus: 'PARTIAL', inventory_deducted: true, ...party,
    orderItems: { create: [{ productId: product.id, quantity: 1, unit: 'PC', price: 100, taxAmount: 5, totalAmount: 105 }] },
    invoice: { create: { totalAmount: 100, taxAmount: 5, finalAmount: 105, status: 'PARTIAL', notes: `Note ${mark}` } },
  } as any, include: { invoice: true } });
  const sale = await order({ partyType: 'CUSTOMER', partyId: customer.id, customerId: customer.id }, 'C');
  await order({ partyType: 'DEALER', partyId: dealer.id }, 'D');
  const payment = await prisma.payment.create({ data: { paymentNumber: `PAY-${mark}`, paidAmount: 50, status: 'PAID', flow: 'IN', sourceModule: 'POS', linkedDocType: 'INVOICE', orderId: sale.id, invoiceId: sale.invoice!.id, accountId: account.id, entityType: 'CUSTOMER', entityId: customer.id, transactionRef: `Ref ${mark}`, createdBy: `By ${mark}` } });
  await prisma.customerLedger.create({ data: { customerId: customer.id, type: 'DEBIT', amount: 105, paymentMode: 'CASH', referenceType: 'SALE', referenceId: sale.id, note: `Ledger ${mark}` } });
  const expense = await prisma.expense.create({ data: { franchiseId, category: `Cat ${mark}`, amount: 77, accountId: account.id, status: 'PAID', paidAmount: 77, payee: `Payee ${mark}`, expenseNumber: `EXP-${mark}` } });
  const cheque = await prisma.cheque.create({ data: { chequeNumber: `CHQ-${mark}`, bankName: 'Bank', payeeName: `Payee ${mark}`, amount: 10, issueDate: new Date(), dueDate: new Date(), franchiseId } });
  const doc = { partyType: 'CUSTOMER' as const, partyId: customer.id, customerId: customer.id, customerName: `Buyer ${mark}`, subTotal: 100, taxAmount: 5, totalAmount: 105, createdBy: admin.id, items: { create: [{ productId: product.id, productName: product.name, quantity: 1, unit: 'PC', rate: 100, taxPercent: 5, taxAmount: 5, totalAmount: 105 }] } };
  const quotation = await prisma.quotation.create({ data: { ...doc, quotationNumber: `QT-${mark}` } as any });
  const salesOrder = await prisma.salesOrder.create({ data: { ...doc, orderNumber: `SO-${mark}`, status: 'CONFIRMED' } as any });
  const proforma = await prisma.proformaInvoice.create({ data: { ...doc, proformaNumber: `PI-${mark}` } as any });
  const challan = await prisma.deliveryChallan.create({ data: { challanNumber: `DC-${mark}`, customerId: customer.id, sourceFranchiseId: franchiseId, status: 'IN_TRANSIT', totalAmount: 105, notes: `Note ${mark}`, items: doc.items } as any });
  const ret = await prisma.returnOrder.create({ data: { returnNumber: `SR-${mark}`, posOrderId: sale.id, customerId: customer.id, reason: `Reason ${mark}`, refundAmount: 10, status: 'PENDING', items: { create: [{ productId: product.id, productName: product.name, quantity: 1, rate: 10, totalAmount: 10 }] } } as any });
  const worker = await prisma.user.create({ data: { email: `worker-${mark}@test.local`.toLowerCase(), fullName: `Worker ${mark}`, passwordHash: 'x', role: 'FRANCHISE_ADMIN', is_active: false, franchiseId } as any });
  const employee = await prisma.employee.create({ data: { userId: worker.id, employeeCode: `EMP-${mark}`, dateOfJoining: new Date(), department: `Dept ${mark}` } });
  const payslip = await prisma.payslip.create({ data: { employeeId: employee.id, month: 1, year: 2026, basicSalary: 1, totalEarnings: 1, totalDeductions: 0, netSalary: 1, components: { mark } } });
  const pipeline = await prisma.pipeline.findFirst() || await prisma.pipeline.create({ data: { name: 'Sales' } });
  const lead = await prisma.lead.create({ data: { pipelineId: pipeline.id, contactName: `Lead ${mark}`, creatorId: admin.id } });
  const waste = await prisma.wasteEntry.create({ data: { inventoryItemId: item.id, franchiseId, quantity: 1, reason: 'DAMAGE', note: `Waste ${mark}`, costAtTime: cost } as any });
  return { mark, account, customer, dealer, item, product, sale, payment, expense, cheque, quotation, salesOrder, proforma, challan, ret, employee, payslip, lead, waste, admin };
}

before(async () => {
  hq = await ensureHq();
  sa = await createUser('SUPER_ADMIN', null);
  A = await createFranchise('AA'); B = await createFranchise('BB');
  faA = await createUser('FRANCHISE_ADMIN', A.id); faB = await createUser('FRANCHISE_ADMIN', B.id);
  own = await furnish(A.id, faA, `MINE${uid()}`.toUpperCase());
  foreign = await furnish(B.id, faB, `THEIRS${uid()}`.toUpperCase(), THEIR_COST);
  hqOnly = await furnish(hq.id, sa, `HQONLY${uid()}`.toUpperCase(), HQ_COST);
  // What only HQ has: suppliers, purchase bills, production, its own bins and
  // the other franchise's supply orders.
  const m = hqOnly.mark;
  const vendor = await prisma.vendor.create({ data: { name: `Vendor ${m}`, contact: `9${Math.floor(1e8 + Math.random() * 9e8)}` } });
  const raw = await prisma.inventoryItem.create({ data: { name: `Raw ${m}`, sku: `RM-${m}`, category: 'RAW_MATERIAL', unit: 'KG', currentStock: 10, franchiseId: null, costPrice: HQ_COST } });
  const po = await prisma.procurementOrder.create({ data: { vendorId: vendor.id, poNumber: `PO-${m}`, totalAmount: 500, notes: `PO ${m}`, franchiseId: hq.id, status: 'RECEIVED', poItems: { create: [{ inventoryItemId: raw.id, quantity: 10, price: HQ_COST }] } } as any });
  await prisma.vendorInvoice.create({ data: { vendorId: vendor.id, poId: po.id, invoiceNumber: `BILL-${m}`, amount: 500, status: 'PENDING' } });
  await prisma.vendorLedger.create({ data: { vendorId: vendor.id, amount: 500, referenceType: 'PURCHASE', paymentMode: 'CASH', type: 'CREDIT', note: `VL ${m}` } as any });
  await prisma.payment.create({ data: { paymentNumber: `VPAY-${m}`, paidAmount: 5, status: 'PAID', flow: 'OUT', entityType: 'VENDOR', entityId: vendor.id, accountId: hqOnly.account.id, transactionRef: `VRef ${m}` } });
  const name = `Store ${m}`;
  const store = await prisma.warehouse.create({ data: { name, nameKey: name.toLowerCase() } });
  await prisma.warehouseBin.create({ data: { warehouseId: store.id, code: `BIN-${m}` } });
  await prisma.franchiseOrder.create({ data: { orderNumber: `FO-${foreign.mark}`, franchiseId: B.id, totalAmount: 100, items: { create: [{ productId: hqOnly.product.id, quantity: 1, unitPrice: 100, totalAmount: 100 }] } } as any });
  await prisma.franchiseLedger.create({ data: { franchiseId: B.id, type: 'DEBIT', amount: 100, balanceAfter: 100, referenceType: 'ORDER', referenceId: `FO-${foreign.mark}` } });
  await prisma.stockRequest.create({ data: { franchiseId: B.id, requestedBy: `Req ${foreign.mark}` } });
  srv = await startServer();
});
after(async () => { await srv?.close(); });

/** GET routes a FRANCHISE_ADMIN is let into, as written in app.ts. */
function franchiseGets() {
  const source = fs.readFileSync(path.join(__dirname, '../../../app.ts'), 'utf8');
  const routers = ['/api/dealers', '/api/business-partners', '/api/alerts', '/api/alerts/summary', '/api/warehouse/bins', '/api/warehouse/primary', '/api/eway-bills', '/api/eway-bills/stats', '/api/eway-bills/sources', '/api/chat/conversations/mine', '/api/chat/unread'];
  return [...routers, ...[...source.matchAll(/^app\.get\('([^']+)',([^\n]*)/gm)]
    .filter(m => !/authorizeRole\(\['SUPER_ADMIN'\]\)/.test(m[2]) && /authenticate/.test(m[2]))
    .map(m => m[1])];
}

test('no list, report or export shows another franchise\'s or HQ\'s own records', async () => {
  const day = (offset: number) => new Date(Date.now() + offset * 864e5).toISOString().slice(0, 10);
  const range = `startDate=${day(-30)}&endDate=${day(1)}&from=${day(-30)}&to=${day(1)}&month=${new Date().getMonth() + 1}&year=${new Date().getFullYear()}&limit=500`;
  const problems: string[] = [];
  let seenOwn = 0;
  for (const route of franchiseGets().filter(r => !r.includes(':') && r !== '/api/backup')) {
    // Asking for the other franchise by name must not help either.
    for (const query of [range, `${range}&franchiseId=${B.id}`, `${range}&stockSource=HQ&scope=HQ&includeAll=true`]) {
      const res = await api('GET', `${route}?${query}`, faA);
      const text = JSON.stringify(res.body ?? '');
      if (res.status >= 500) problems.push(`${route}: ${res.status} ${text.slice(0, 160)}`);
      if (text.includes(foreign.mark)) problems.push(`${route}: shows the other franchise (${text.match(new RegExp(`.{0,50}${foreign.mark}`))?.[0]})`);
      if (text.includes(hqOnly.mark)) problems.push(`${route}: shows HQ's records (${text.match(new RegExp(`.{0,50}${hqOnly.mark}`))?.[0]})`);
      if (text.includes('41.37')) problems.push(`${route}: shows HQ's purchase cost (${text.match(/.{0,60}41\.37/)?.[0]})`);
      if (text.includes('43.91')) problems.push(`${route}: shows the other franchise's purchase cost`);
      if (text.includes(own.mark)) seenOwn++;
    }
  }
  assert.deepEqual([...new Set(problems)], []);
  assert.ok(seenOwn > 40, `own data appears in ${seenOwn} replies`);
});

test('another franchise\'s records cannot be opened or changed by their id', async () => {
  const t = foreign;
  const inv = t.sale.invoice.id;
  const targets: Array<[string, string, any?]> = [
    ['GET', `/api/inventory/items/${t.item.id}`], ['GET', `/api/orders/${t.sale.id}`], ['GET', `/api/invoices/${t.sale.id}`],
    ['POST', `/api/orders/${t.sale.id}/items`, { items: [{ productId: t.product.id, quantity: 1 }] }],
    ['PATCH', `/api/orders/${t.sale.id}/status`, { status: 'CANCELLED' }], ['PATCH', `/api/kds/orders/${t.sale.id}/status`, { status: 'COMPLETED' }],
    ['POST', `/api/orders/${t.sale.id}/pay`, { method: 'CASH', accountId: own.account.id }],
    ['GET', `/api/accounting/expenses/${t.expense.id}`], ['POST', `/api/accounting/expenses/${t.expense.id}/payment`, { amount: 1, accountId: own.account.id }], ['DELETE', `/api/accounting/expenses/${t.expense.id}`],
    ['POST', `/api/accounting/payments/${t.payment.id}/cancel`, { reason: 'x' }],
    ['POST', '/api/accounting/payments', { flow: 'IN', amount: 1, method: 'CASH', sourceAccount: t.account.id }],
    ['POST', '/api/accounting/payments', { flow: 'IN', amount: 1, method: 'CASH', sourceAccount: own.account.id, entityType: 'CUSTOMER', entityId: t.customer.id }],
    ['GET', `/api/accounts/${t.account.id}`], ['DELETE', `/api/accounts/${t.account.id}`], ['PATCH', `/api/cheques/${t.cheque.id}/status`, { status: 'CLEARED' }],
    ['GET', `/api/franchise/${B.id}`], ['PATCH', `/api/franchise/${B.id}`, { name: 'Stolen' }], ['GET', `/api/franchise/${B.id}/users`], ['GET', `/api/franchise/${B.id}/photo`], ['GET', `/api/franchise/${B.id}/documents`],
    ['PATCH', `/api/users/${faB.id}/reset-password`, { password: 'Changed@123', newPassword: 'Changed@123' }],
    ...['', '/history', '/items'].map(x => ['GET', `/api/customers/${t.customer.id}${x}`] as [string, string]), ['PATCH', `/api/customers/${t.customer.id}`, { name: 'x' }], ['DELETE', `/api/customers/${t.customer.id}`],
    ...['', '/transactions', '/items'].map(x => ['GET', `/api/dealers/${t.dealer.id}${x}`] as [string, string]), ['PATCH', `/api/dealers/${t.dealer.id}`, { name: 'x' }], ['DELETE', `/api/dealers/${t.dealer.id}`],
    ['GET', `/api/loyalty/${t.customer.id}`], ['POST', '/api/loyalty/add-points', { customerId: t.customer.id, points: 5 }], ['POST', '/api/loyalty/redeem', { customerId: t.customer.id, points: 5 }],
    ['GET', `/api/waste/${t.waste.id}`], ['GET', `/api/crm/leads/${t.lead.id}`], ['PATCH', `/api/crm/leads/${t.lead.id}`, { contactName: 'x' }], ['DELETE', `/api/crm/leads/${t.lead.id}`],
    ['GET', `/api/employees/${t.employee.id}`], ['PATCH', `/api/employees/${t.employee.id}`, { department: 'x' }], ['POST', `/api/employees/${t.employee.id}/clock-in`, {}], ['GET', `/api/employees/${t.employee.id}/leave-balances`],
    ['POST', '/api/leaves', { employeeId: t.employee.id, startDate: new Date(), endDate: new Date() }],
    ['GET', `/api/payroll/payslips/${t.payslip.id}`], ['PATCH', `/api/payroll/payslips/${t.payslip.id}/mark-paid`, { accountId: own.account.id }], ['POST', '/api/payroll/payslips', { employeeId: t.employee.id, month: 2, year: 2026 }],
    ['GET', `/api/sales/quotations/${t.quotation.id}`], ['PATCH', `/api/sales/quotations/${t.quotation.id}`, { notes: 'x' }], ['POST', `/api/sales/quotations/${t.quotation.id}/convert-to-sale`, {}], ['POST', `/api/estimates/${t.quotation.id}/convert-to-sales-order`, {}],
    ['GET', `/api/sales/orders/${t.salesOrder.id}`], ['PATCH', `/api/sales/orders/${t.salesOrder.id}`, { status: 'CANCELLED' }], ['POST', `/api/sales/orders/${t.salesOrder.id}/convert-to-sale`, {}],
    ['GET', `/api/sales/proforma-invoices/${t.proforma.id}`], ['PUT', `/api/sales/proforma-invoices/${t.proforma.id}/status`, { status: 'CANCELLED' }], ['POST', `/api/sales/proforma-invoices/${t.proforma.id}/convert`, {}],
    ['GET', `/api/sales/invoices/${inv}`], ['GET', `/api/sales/invoices/${t.sale.id}/fulfilment`], ['GET', `/api/sales/invoices/${t.sale.id}/dispatch-review`], ['POST', `/api/sales/invoices/${inv}/cancel`, {}],
    ['POST', '/api/sales/returns', { posOrderId: t.sale.id, reason: 'x', items: [{ productId: t.product.id, productName: t.product.name, quantity: 1, rate: 1 }] }],
    ['PATCH', `/api/sales/returns/${t.ret.id}`, { status: 'APPROVED' }], ['POST', `/api/sales/returns/${t.ret.id}/refund`, {}],
    ['GET', `/api/sales/delivery-challans/${t.challan.id}`], ['PATCH', `/api/sales/delivery-challans/${t.challan.id}`, { vehicleNo: 'x' }], ['DELETE', `/api/sales/delivery-challans/${t.challan.id}`], ['POST', `/api/sales/delivery-challans/${t.challan.id}/deliver`, {}], ['POST', `/api/sales/delivery-challans/${t.challan.id}/convert-to-sale`, {}],
    ['GET', `/api/sales/delivery-challans/prefill-from-invoice/${t.sale.id}`],
  ];
  // Selling to another franchise's customer or dealer.
  const line = { productId: own.product.id, productName: own.product.name, quantity: 1, unit: 'PC', rate: 100, price: 100 };
  const to = { partyType: 'CUSTOMER', customerId: t.customer.id, partyId: t.customer.id, items: [line] };
  for (const url of ['/api/sales/quotations', '/api/sales/orders', '/api/sales/proforma-invoices', '/api/sales/invoices', '/api/sales/delivery-challans']) targets.push(['POST', url, to]);
  for (const url of ['/api/sales/quotations', '/api/sales/invoices']) targets.push(['POST', url, { partyType: 'DEALER', partyId: t.dealer.id, dealerId: t.dealer.id, items: [line] }]);
  targets.push(['POST', '/api/pos/checkout', { ...to, accountId: own.account.id, subTotal: 100, taxAmount: 5, discountAmount: 0, totalAmount: 105, paymentMode: 'CASH' }]);

  const open: string[] = [];
  for (const [method, url, body] of targets) {
    const res = await api(method, url, faA, body);
    if (![403, 404].includes(res.status)) open.push(`${method} ${url}: ${res.status} ${JSON.stringify(res.body).slice(0, 140)}`);
  }
  assert.deepEqual(open, []);
});

test('what HQ paid for a product, and its recipe, stay with HQ', async () => {
  const seen = ok(await api('GET', `/api/products/${hqOnly.product.id}`, faA));
  assert.ok(!JSON.stringify(seen).includes('recipeItems'));
  const list = ok(await api('GET', '/api/products?stockSource=HQ&includeAll=true', faA));
  const row = list.find((p: any) => p.id === hqOnly.product.id);
  assert.deepEqual([row.costPrice, row.purchasePrice, row.customerPrice], [0, 0, 100]);
  const mine = ok(await api('GET', '/api/products', faA)).find((p: any) => p.id === own.product.id);
  assert.equal(mine.costPrice, 40, 'a franchise sees its own cost');
});

test('settings of the whole company are HQ\'s to change', async () => {
  const denied: Array<[string, string, any]> = [
    ['PATCH', '/api/settings/company', { name: 'x' }], ['POST', '/api/leave-types', { name: 'x' }], ['POST', '/api/shifts', { name: 'x' }],
    ['POST', '/api/payroll/components', {}], ['POST', '/api/payroll/runs', {}], ['POST', '/api/crm/pipelines', { name: 'x' }], ['POST', '/api/franchise', { name: 'x' }], ['POST', '/api/employees', {}],
  ];
  for (const [method, url, body] of denied) assert.equal((await api(method, url, faA, body)).status, 403, url);
});

test('a franchise opens and sells with its own records', async () => {
  const t = own;
  for (const url of [`/api/customers/${t.customer.id}`, `/api/dealers/${t.dealer.id}`, `/api/accounts/${t.account.id}`, `/api/sales/quotations/${t.quotation.id}`, `/api/sales/orders/${t.salesOrder.id}`, `/api/sales/proforma-invoices/${t.proforma.id}`,
    `/api/sales/invoices/${t.sale.invoice.id}`, `/api/sales/delivery-challans/${t.challan.id}`, `/api/employees/${t.employee.id}`, `/api/payroll/payslips/${t.payslip.id}`, `/api/crm/leads/${t.lead.id}`, `/api/waste/${t.waste.id}`, `/api/accounting/expenses/${t.expense.id}`]) ok(await api('GET', url, faA));
  const walkIn = { partyType: 'CUSTOMER', customerName: 'Walk-in', items: [{ productId: t.product.id, productName: t.product.name, quantity: 1, unit: 'PC', rate: 100, price: 100 }] };
  const made = ok(await api('POST', '/api/sales/quotations', faA, walkIn), 201);
  const list = JSON.stringify(ok(await api('GET', '/api/sales/quotations', faA)));
  assert.ok(list.includes(made.quotationNumber) && list.includes(t.quotation.quotationNumber));
  assert.equal((await api('GET', `/api/sales/quotations/${made.id}`, faB)).status, 403);
  assert.equal((await api('POST', '/api/pos/checkout', faA, { ...walkIn, items: [{ ...walkIn.items[0], quantity: -2 }], accountId: t.account.id, subTotal: 1, taxAmount: 0, discountAmount: 0, totalAmount: 1, paymentMode: 'CASH' })).status, 400);
});
