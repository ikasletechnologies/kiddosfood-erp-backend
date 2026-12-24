// Reports that must agree with the business: a sale counts when it is invoiced,
// unsold stock is not a loss, and a cancelled payment is not a new purchase.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, ensureHq, createFranchise, createAccount, uid } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';
import { FinanceService } from '../../../modules/finance/finance.service';
import { ProcurementService } from '../../../modules/procurement/procurement.service';
import { CustomerService } from '../../../modules/customers/customer.service';
import { ledgerTotals } from '../../../utils/ledger-totals.util';

requireTestDatabase();
console.log = () => {};

let hq: any;
before(async () => { hq = await ensureHq(); });

const product = () => { const sku = `FG-${uid()}`; return prisma.product.create({ data: { name: `Pack ${sku}`, sku, basePrice: 100, taxPercent: 5 } }); };
/** One invoice of 100 + 5% whose goods cost 40. */
const sale = async (franchiseId: string, p: any, invoiceStatus: string, order: any = {}) => {
  const o = await prisma.order.create({ data: {
    invoiceNum: `INV-T-${uid()}`, franchiseId, subTotal: 100, taxAmount: 5, totalAmount: 105, orderType: 'TAX_INVOICE', status: 'PENDING', ...order,
    orderItems: { create: [{ productId: p.id, quantity: 1, price: 100, taxAmount: 5, totalAmount: 105, totalCost: 40 }] },
  } });
  await prisma.invoice.create({ data: { orderId: o.id, totalAmount: 100, taxAmount: 5, finalAmount: 105, status: invoiceStatus } });
  return o;
};

test('Profit & Loss counts every invoice once billed, paid or not, and never a cancelled one', async () => {
  const f = await createFranchise('PL');
  const p = await product();
  for (const status of ['PAID', 'PARTIAL', 'UNPAID', 'PENDING']) await sale(f.id, p, status);
  await sale(f.id, p, 'UNPAID', { orderType: 'DINE_IN', status: 'COMPLETED' });
  await sale(f.id, p, 'CANCELLED', { status: 'CANCELLED' });
  await sale(f.id, p, 'CANCELLED');
  await sale(f.id, p, 'PAID', { status: 'CANCELLED' });

  const pl = await FinanceService.getProfitAndLoss({ franchiseId: f.id });
  assert.deepEqual([pl.revenue, pl.taxPayable, pl.cogs, pl.grossProfit], [500, 25, 200, 300]);
});

test('Item Wise Profit: unsold stock is no loss, and a sold item costs what the Profit & Loss says', async () => {
  const f = await createFranchise('IP');
  const vendor = await prisma.vendor.create({ data: { name: `Vendor ${uid()}`, contact: '0', status: 'ACTIVE', franchiseId: f.id } });
  const sku = `RM-${uid()}`;
  const flour = await prisma.inventoryItem.create({ data: { name: `Flour ${sku}`, sku, category: 'RAW_MATERIAL', unit: 'KG', costPrice: 50, currentStock: 100, franchiseId: f.id } });
  const po = await prisma.procurementOrder.create({ data: { vendorId: vendor.id, franchiseId: f.id, totalAmount: 5000, status: 'RECEIVED', poNumber: `PO-T-${uid()}`, poItems: { create: [{ inventoryItemId: flour.id, itemName: flour.name, quantity: 100, price: 50 } as any] } } });
  await prisma.goodsReceipt.create({ data: { grnNumber: `GRN-T-${uid()}`, poId: po.id, vendorId: vendor.id, status: 'COMPLETED', items: { create: [{ materialId: flour.id, quantity: 100, rejectedQty: 0, receivedQty: 100, acceptedQty: 100, price: 50 } as any] } } as any });
  const p = await product();
  await sale(f.id, p, 'UNPAID');

  const rows = await FinanceService.getItemWiseProfitLoss(f.id);
  const bought = rows.find(r => r.itemName === flour.name)!;
  assert.deepEqual([bought.purchase, bought.cost, bought.netProfitLoss], [5000, 0, 0]);
  const sold = rows.find(r => r.itemName === p.name)!;
  assert.deepEqual([sold.sale, sold.cost, sold.netProfitLoss], [105, 40, 65]);

  // A return takes the sale and its cost back, but only once it is approved.
  const back = await prisma.returnOrder.create({ data: { returnNumber: `RET-T-${uid()}`, franchise: { connect: { id: f.id } }, status: 'PENDING', reason: 'test', refundAmount: 105, items: { create: [{ productId: p.id, productName: p.name, quantity: 1, rate: 100, taxableValue: 100, totalAmount: 105, costReversal: 40 }] } } as any });
  const now = async () => { const r = (await FinanceService.getItemWiseProfitLoss(f.id)).find(x => x.itemName === p.name)!; return [r.saleReturn, r.cost, r.netProfitLoss]; };
  assert.deepEqual(await now(), [0, 40, 65]);
  await prisma.returnOrder.update({ where: { id: back.id }, data: { status: 'APPROVED' } });
  assert.deepEqual(await now(), [105, 0, 0]);
});

test('Vendor: cancelling a payment lowers what was paid and leaves total purchased and the balance right', async () => {
  const cash = await createAccount(hq.id, 10000);
  const vendor = await prisma.vendor.create({ data: { name: `Vendor ${uid()}`, contact: '0', status: 'ACTIVE' } });
  await prisma.vendorLedger.create({ data: { vendorId: vendor.id, type: 'CREDIT', amount: 5250, balanceAfterTransaction: 5250, paymentMode: 'CASH', referenceType: 'PURCHASE', referenceId: `BILL-${uid()}` } });
  const pay: any = await ProcurementService.recordPayment(vendor.id, { amount: 2000, note: 'part', accountId: cash.id, paymentMode: 'CASH' });
  const totals = async () => { const v: any = await ProcurementService.getVendorById(vendor.id); return [v.totalPurchased, v.totalPayments, v.totalPaid, v.balance]; };
  assert.deepEqual(await totals(), [5250, 2000, 2000, 3250]);

  await FinanceService.cancelPayment(pay.id, null, 'test');
  assert.deepEqual(await totals(), [5250, 0, 0, 5250]);
  const listed: any = (await ProcurementService.getVendors({})).find((v: any) => v.id === vendor.id);
  assert.deepEqual([listed.totalPurchased, listed.totalPaid, listed.balance], [5250, 0, 5250]);
  const s: any = await FinanceService.getPartyStatement({ partyId: vendor.id, partyType: 'VENDOR' } as any);
  assert.deepEqual([s.summary.totalPurchase, s.summary.totalMoneyOut, s.closingBalance], [5250, 0, 5250]);

  // A manual correction has no document and still counts by its type.
  await ProcurementService.recordAdjustment(vendor.id, 100, 'CREDIT', 'missed freight');
  assert.deepEqual(await totals(), [5350, 0, 0, 5350]);
});

test('Customer: a refund, a cancelled receipt and an edited invoice do not raise total sales wrongly', async () => {
  const c = await prisma.customer.create({ data: { name: `Cust ${uid()}` } });
  const row = (type: any, amount: number, referenceType: any, referenceId: string) => prisma.customerLedger.create({ data: { customerId: c.id, type, amount, paymentMode: 'CASH', referenceType, referenceId } });
  await row('DEBIT', 73.5, 'SALE', 'order-1');
  await row('CREDIT', 73.5, 'PAYMENT', 'pay-1');
  await row('CREDIT', 36.75, 'RETURN', 'ret-1');
  await row('DEBIT', 36.75, 'PAYMENT', 'refund-1');
  const mine = async () => { const r = (await CustomerService.getLedgerSummary()).find(x => x.customerId === c.id)!; return [r.totalSales, r.totalPaid, r.balance]; };
  assert.deepEqual(await mine(), [73.5, 73.5, 0]);
  const s: any = await FinanceService.getPartyStatement({ partyId: c.id, partyType: 'CUSTOMER' } as any);
  assert.deepEqual([s.summary.totalSale, s.summary.totalMoneyIn, s.closingBalance], [73.5, 73.5, 0]);

  await row('DEBIT', 73.5, 'ADJUSTMENT', 'pay-1');   // receipt cancelled
  await row('CREDIT', 10, 'ADJUSTMENT', 'order-1');  // invoice edited down
  assert.deepEqual(await mine(), [63.5, 0, 63.5]);
});

test('billed minus settled is always the ledger balance', () => {
  const rows = [
    { type: 'CREDIT', amount: 500, referenceType: 'OPENING_BALANCE', referenceId: 'OB-1' },
    { type: 'DEBIT', amount: 200, referenceType: 'ADVANCE', referenceId: 'a' },
    { type: 'CREDIT', amount: 200, referenceType: 'ADJUSTMENT', referenceId: 'a' },
    { type: 'CREDIT', amount: 50, referenceType: 'REFUND', referenceId: 'b' },
    { type: 'DEBIT', amount: 30, referenceType: 'ADJUSTMENT', referenceId: null },
  ];
  assert.deepEqual(ledgerTotals(rows, 'CREDIT'), { billed: 500, settled: -20, payments: 0, returns: 0 });
});
