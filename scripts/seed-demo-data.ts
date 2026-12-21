/**
 * Fills the main screens with demo records: 5 of each at HQ, 5 branches with a
 * login each, 5 of each at the first branch and 1 of each at the others.
 *
 *   npx tsx scripts/seed-demo-data.ts
 *
 * Everything goes through the ERP's own API (in this process, not the running
 * server), so stock, ledgers, totals and numbering come out as in real use.
 * Names start with "Demo". Nothing leaves this computer: the website link is
 * off here and E-Way Bills stay drafts. Only for a database on this computer,
 * and only once; take a backup first, because that is the way to undo it.
 */
process.env.STORE_LINK_SECRET = ''; // before dotenv, which keeps a value already set
import 'dotenv/config';
import '../src/lib/startup-checks';
import type { AddressInfo } from 'net';
import prisma from '../src/lib/prisma';
import { JwtUtil } from '../src/lib/jwt.util';
import { purchaseBusinessDate } from '../src/modules/procurement/purchase-dates';
import app from '../src/app';

const N = 5;
const PASSWORD = 'Demo@12345';
const print = console.log.bind(console);
console.log = () => {}; // the services log every step

const places = [['Chennai', '600001'], ['Coimbatore', '641001'], ['Madurai', '625001'], ['Salem', '636001'], ['Trichy', '620001']];
const address = (i: number) => ({ address: `${i + 1} Demo Street, ${places[i][0]}`, city: places[i][0], district: places[i][0], state: 'Tamil Nadu', pincode: places[i][1] });
let nextPhone = 9000010000;
const phone = () => String(nextPhone++);
const customerPrice = (i: number) => 120 + i * 5; // excluding GST, per demo product
const inDays = (d: number) => new Date(Date.now() + d * 86400000).toISOString();
const each = <T>(fn: (i: number) => Promise<T>, n = N) => Array.from({ length: n }).reduce<Promise<T[]>>(async (done, _, i) => [...await done, await fn(i)], Promise.resolve([]));

let base = '';
const counts: Record<string, number> = {};
type Who = { token: string; franchiseId: string };
async function api(who: Who, method: string, path: string, body?: any, count?: string): Promise<any> {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${who.token}` }, body: body && JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 600)}\nsent: ${JSON.stringify(body)?.slice(0, 600)}`);
  if (count) counts[count] = (counts[count] || 0) + 1;
  return text ? JSON.parse(text) : null;
}

/** Vendors to purchase returns, in the books of whoever is signed in. */
async function purchases(who: Who, tag: string, n: number, accountId: string, warehouseId: string, hq: boolean) {
  const names = ['Ragi', 'Kambu', 'Thinai', 'Samai', 'Varagu'];
  return each(async i => {
    const vendor = await api(who, 'POST', '/api/vendors', { name: `Demo ${tag} Vendor ${i + 1}`, contact: phone(), ...address(i), category: 'RAW_MATERIAL', paymentTerms: 'NET_30', creditLimit: 50000 }, `${tag}: Vendors`);
    const material = await api(who, 'POST', '/api/raw-materials', { name: `Demo ${tag === 'HQ' ? '' : tag + ' '}${names[i]} Grain`, unit: 'KG', category: 'RAW_MATERIAL', gstRate: 5, minimumStock: 10 }, `${tag}: Raw materials`);
    if (!hq) await api(who, 'POST', '/api/purchase-requests', { department: 'Kitchen', requestedBy: `Demo ${tag}`, notes: 'Demo request', items: [{ inventoryItemId: material.id, quantity: 100, unit: 'KG' }] }, `${tag}: Purchase requests`);
    const po = await api(who, 'POST', '/api/purchase-orders', { vendorId: vendor.id, warehouseId, expectedDeliveryDate: purchaseBusinessDate(), status: 'APPROVED', notes: 'Demo order', items: [{ inventoryItemId: material.id, quantity: 100, price: 40 + i * 5, gstRate: 5, unit: 'KG' }] }, `${tag}: Purchase orders`);
    const { grn } = await api(who, 'POST', `/api/purchase-orders/${po.id}/grns`, { items: [{ poItemId: po.poItems[0].id, receivedQty: 100, expDate: inDays(240), ...(hq ? { warehouseId } : {}) }] }, `${tag}: GRNs + purchase bills`);
    const bill = await prisma.vendorInvoice.findFirstOrThrow({ where: { grnId: grn.id } });
    await api(who, 'POST', `/api/vendors/${vendor.id}/payment`, { amount: 1000, accountId, paymentMode: 'CASH', vendorInvoiceId: bill.id, note: 'Demo part payment' }, `${tag}: Vendor payments`);
    const ret = await api(who, 'POST', '/api/purchase/returns', { vendorId: vendor.id, procurementOrderId: po.id, reason: 'Demo: damaged bag', items: [{ itemName: material.name, quantity: 2, unit: 'KG', rate: 1 }] }, `${tag}: Purchase returns`);
    if (i % 2 === 0) await api(who, 'PATCH', `/api/purchase/returns/${ret.id}`, { status: 'COMPLETED', reason: 'Demo: damaged bag' });
    return { vendor, material };
  }, n);
}

/** Customers to sales returns, selling `products` that this seller has in stock. */
async function sales(who: Who, tag: string, n: number, accountId: string, products: any[]) {
  const sellable = (i: number) => products[i % products.length];
  const line = (i: number, quantity: number) => ({ productId: sellable(i).id, productName: sellable(i).name, quantity, unit: 'PC', rate: 100, taxPercent: 5 });
  await each(async i => {
    const customer = await api(who, 'POST', '/api/customers', { name: `Demo ${tag} Customer ${i + 1}`, phone: phone(), email: `demo.${tag.toLowerCase().replace(/\W+/g, '')}.customer${i + 1}@example.com`, ...address(i), creditLimit: 25000 }, `${tag}: Customers`);
    const dealer = await api(who, 'POST', '/api/dealers', { name: `Demo ${tag} Dealer ${i + 1}`, phone: phone(), ...address(i), creditLimit: 50000, franchiseId: who.franchiseId }, `${tag}: Dealers`);
    const party = { partyType: 'CUSTOMER', partyId: customer.id, customerId: customer.id, customerName: customer.name, customerPhone: customer.phone, stateOfSupply: 'Tamil Nadu' };
    const items = [line(i, 2)];
    await api(who, 'POST', '/api/sales/quotations', { ...party, validUntil: inDays(15), items, notes: 'Demo estimate' }, `${tag}: Estimates`);
    await api(who, 'POST', '/api/sales/orders', { ...party, deliveryDate: inDays(3), items, notes: 'Demo order' }, `${tag}: Sales orders`);
    await api(who, 'POST', '/api/sales/proforma-invoices', { ...party, items, notes: 'Demo proforma' }, `${tag}: Proforma invoices`);
    const invoice = await api(who, 'POST', '/api/sales/invoices', { ...party, franchiseId: who.franchiseId, pendingAllocationConfirmed: true, items, notes: 'Demo invoice' }, `${tag}: Sale invoices`);
    await api(who, 'POST', '/api/accounting/payments', { franchiseId: who.franchiseId, flow: 'IN', amount: 50, sourceAccount: accountId, method: 'CASH', entityType: 'CUSTOMER', entityId: customer.id, invoiceId: invoice.id, note: 'Demo part payment' }, `${tag}: Payments received`);
    const challan = await api(who, 'POST', '/api/sales/delivery-challans', { dealerId: dealer.id, vehicleNo: `TN01AB100${i}`, driverName: `Demo Driver ${i + 1}`, stateOfSupply: 'Tamil Nadu', status: i % 2 ? 'DRAFT' : 'IN_TRANSIT', items: [line(i, 1)], notes: 'Demo challan' }, `${tag}: Delivery challans`);
    const eway = await api(who, 'GET', `/api/eway-bills/prefill?sourceType=DELIVERY_CHALLAN&sourceId=${challan.id}`);
    await api(who, 'POST', '/api/eway-bills', { ...eway, transDistance: 120, items: eway.items.map((x: any) => ({ ...x, hsnCode: x.hsnCode || '1904' })) }, `${tag}: E-Way Bill drafts`);
    const price = customerPrice(i % products.length), total = Math.round(2 * price * 105 / 100); // bills round to the rupee
    const bill = await api(who, 'POST', '/api/pos/checkout', { franchiseId: who.franchiseId, customerId: customer.id, customerName: customer.name, accountId, items: [{ productId: sellable(i).id, quantity: 2, price }], subtotal: 2 * price, taxAmount: total - 2 * price, totalAmount: total, paidAmount: total, paymentMode: 'CASH' }, `${tag}: Counter bills`);
    const ret = await api(who, 'POST', '/api/sales/returns', { posOrderId: bill.order?.id || bill.id, reason: 'Demo: customer changed mind', items: [{ productId: sellable(i).id, productName: sellable(i).name, quantity: 1, rate: 100 }] }, `${tag}: Sales returns`);
    if (i % 2 === 0) await api(who, 'PATCH', `/api/sales/returns/${ret.id}`, { status: 'APPROVED' });
  }, n);
}

const expenses = (who: Who, tag: string, n: number, accountId: string) => each(i =>
  api(who, 'POST', '/api/accounting/expenses', { franchiseId: who.franchiseId, category: ['Rent', 'Electricity', 'Transport', 'Maintenance', 'Office Supplies'][i], payee: `Demo Payee ${i + 1}`, amount: 500 + i * 250, description: 'Demo expense', accountId, paymentMode: 'CASH', isPaidImmediately: i % 2 === 0 }, `${tag}: Expenses`), n);

const accounts = async (who: Who, tag: string) => (await each(i =>
  api(who, 'POST', '/api/accounts', { franchiseId: who.franchiseId, name: `Demo ${tag} ${['Cash', 'SBI Bank', 'HDFC Bank', 'UPI', 'Petty Cash'][i]}`, type: ['CASH', 'BANK', 'BANK', 'UPI', 'CASH'][i], balance: 100000 }, `${tag}: Accounts`)))[0].id as string;

async function main() {
  const url = new URL(process.env.DATABASE_URL || '');
  if (!['localhost', '127.0.0.1'].includes(url.hostname) || process.env.NODE_ENV === 'production') throw new Error('Demo data is only for a database on this computer.');
  if (await prisma.franchise.count({ where: { name: { startsWith: 'Demo ' } } }) || await prisma.vendor.count({ where: { name: { startsWith: 'Demo ' } } })) throw new Error('This database already has demo data. Restore the backup before seeding again.');
  const hqRow = await prisma.franchise.findFirstOrThrow({ where: { isHQ: true } });
  const warehouseId = hqRow.primaryWarehouseId;
  if (!warehouseId) throw new Error('Set up the Central Warehouse first.');
  const adminRow = await prisma.user.findFirstOrThrow({ where: { role: 'SUPER_ADMIN', is_active: true } });
  const sign = (u: any) => JwtUtil.generateAccessToken({ userId: u.id, role: u.role, franchiseId: u.franchiseId, email: u.email || undefined });
  const admin: Who = { token: sign(adminRow), franchiseId: hqRow.id };
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(done => server.once('listening', () => done()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // HQ: warehouse, money, buying
    await each(i => api(admin, 'POST', '/api/warehouse/central/bins', { code: `DEMO-${i + 1}`, description: `Demo rack ${i + 1}`, capacity: 500 }, 'HQ: Warehouse bins'));
    const cash = await accounts(admin, 'HQ');
    const bought = await purchases(admin, 'HQ', N, cash, warehouseId, true);

    // HQ: recipe -> production -> packets in stock, priced
    const products = await each(async i => {
      const { material } = bought[i];
      const name = `Demo ${['Ragi', 'Kambu', 'Thinai', 'Samai', 'Varagu'][i]} Mix`;
      const product = await api(admin, 'POST', '/api/products', { name, sku: `FG-DEMO${i + 1}-500G`, category: 'HEALTH MIX', basePrice: 80 + i * 5, taxPercent: 5, productType: 'FINISHED_GOOD', description: 'Demo product', shelfLifeDays: 120 }, 'HQ: Products');
      const item = await prisma.inventoryItem.findFirstOrThrow({ where: { sku: product.sku, franchiseId: null } });
      await api(admin, 'PUT', `/api/sales/set-price/products/${item.id}/prices`, { customerPrice: customerPrice(i), dealerPrice: 100 + i * 5, franchisePrice: 80 + i * 5, upcountryFranchisePrice: 85 + i * 5, mrp: 150 + i * 5, reason: 'Demo price' }, 'HQ: Prices set');
      const recipe = await api(admin, 'POST', '/api/recipes', { name: `${name} Recipe`, productId: product.id, category: 'HEALTH MIX', yieldQty: 50, yieldUnit: 'KG', instructions: 'Demo: clean, roast, grind and cool.', items: [{ inventoryItemId: material.id, quantityRequired: 50, unit: 'KG' }] }, 'HQ: Recipes');
      const run = await api(admin, 'POST', '/api/production/batch', { recipeId: recipe.id, quantity: 1, warehouseId, productionType: 'BULK', expiryDate: inDays(120) }, 'HQ: Production batches');
      const done = await api(admin, 'POST', `/api/production/${run.id}/approve`, { actualYield: 50, remarks: 'Demo batch', expiryDate: inDays(120) });
      // 40 of 50 KG are packed, so every batch also shows in the Packaging Queue.
      await api(admin, 'POST', `/api/production/batches/${done.batch.id}/package-confirm`, { packetSize: '500 G', packedQty: 80, damagedQty: 1, productId: product.id }, 'HQ: Packaging runs');
      await api(admin, 'POST', '/api/waste', { itemId: material.id, quantity: 1, reason: 'DAMAGED', note: 'Demo wastage', warehouseId }, 'HQ: Wastage');
      return product;
    });
    await sales(admin, 'HQ', N, cash, products);
    await expenses(admin, 'HQ', N, cash);
    await each(i => api(admin, 'POST', '/api/reports/loans', { franchiseId: hqRow.id, accountName: `Demo Loan ${i + 1}`, accountNumber: `DEMOLN00${i + 1}`, lenderName: `Demo Lender ${i + 1}`, loanType: 'TERM_LOAN', principalAmount: 100000 + i * 50000, interestRate: 10 }, 'HQ: Loans'));

    // Branches: a login each, stock from HQ, then their own books
    await each(async i => {
      const tag = `Branch ${i + 1}`, email = `branch${i + 1}@demo.local`, n = i === 0 ? N : 1;
      const branch = await api(admin, 'POST', '/api/franchise', { name: `Demo ${tag} - ${places[i][0]}`, location: places[i][0], ownerName: `Demo Owner ${i + 1}`, contactNum: phone(), gstNumber: `33AAAAA000${i + 1}A1Z5`, address: address(i).address, pincode: places[i][1], adminUser: { fullName: `Demo Owner ${i + 1}`, email, password: PASSWORD } }, 'Branches + logins');
      const me: Who = { token: sign(await prisma.user.findFirstOrThrow({ where: { email } })), franchiseId: branch.id };
      const store = await api(me, 'POST', '/api/warehouses', { name: `Demo ${tag} Store`, location: places[i][0], type: 'FRANCHISE' }, 'Branch warehouses');
      const branchCash = await accounts(me, tag);

      // Delivered order: the branch gets real stock of all five products.
      const lines = products.map(p => ({ productId: p.id, quantity: 10 }));
      const order = await api(me, 'POST', '/api/franchise-orders', { orderType: 'STOCK', items: lines, notes: 'Demo stock order' }, 'Franchise orders');
      for (const status of ['APPROVED', 'DISPATCHED']) await api(admin, 'PATCH', `/api/franchise-orders/${order.id}/status`, { status });
      await api(me, 'PATCH', `/api/franchise-orders/${order.id}/status`, { status: 'DELIVERED' });
      await api(me, 'POST', `/api/franchise-orders/${order.id}/payment`, { amount: 1000, accountId: branchCash }, 'Franchise order payments');

      // One request per branch: two waiting, one rejected, two approved into orders.
      const request = await api(me, 'POST', '/api/franchise/product-requests', { products: [{ productId: products[i].id, quantity: 2 }], requestNotes: 'Demo request', requiredByDate: inDays(5) }, 'Product requests');
      if (i === 1) await api(admin, 'PATCH', `/api/franchise/product-requests/${request.id}/reject`, { rejectionReason: 'Demo: out of season' });
      if (i >= 3) await api(admin, 'PATCH', `/api/franchise/product-requests/${request.id}/approve`, {});

      const chat = await api(admin, 'POST', `/api/chat/conversations/franchise/${branch.id}`);
      const conversationId = chat.id || chat.conversation?.id;
      await api(me, 'POST', `/api/chat/conversations/${conversationId}/messages`, { content: `Hello HQ, this is a demo message from ${tag}.` }, 'Chats');
      await api(admin, 'POST', `/api/chat/conversations/${conversationId}/messages`, { content: 'Hello, your stock is on the way.' });

      await purchases(me, tag, n, branchCash, store.id, false);
      await sales(me, tag, n, branchCash, products);
      await expenses(me, tag, n, branchCash);
    });
  } finally {
    server.closeAllConnections();
    server.close();
    for (const [what, n] of Object.entries(counts)) print(`${String(n).padStart(3)}  ${what}`);
  }
  print('\nDone. Branch logins: branch1@demo.local to branch5@demo.local');
}

main().catch(e => { console.error('\nSTOPPED:', e.message); process.exitCode = 1; }).finally(() => prisma.$disconnect());
