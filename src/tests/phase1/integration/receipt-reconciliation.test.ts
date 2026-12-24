import { test } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../../../lib/prisma';
import { requireTestDatabase, ensureHq, createFranchise, createAccount, createStockedItem, balanceOf, uid, createUser } from '../helpers/fixtures';
import { LogisticsService as Transfers } from '../../../modules/logistics/logistics.service';
import { LogisticsService as Legacy } from '../../../modules/franchise/logistics.service';
import { FranchiseOrderService as Orders } from '../../../modules/franchise/franchise-order.service';
import { FinanceService } from '../../../modules/finance/finance.service';
import { POSService } from '../../../modules/pos/pos.service';

requireTestDatabase();

test('both routes protect issued stock and cumulative receipts credit only the difference', async () => {
  await ensureHq();
  const a = await createFranchise(), b = await createFranchise();
  const admin = await createUser('SUPER_ADMIN', null);
  const actor = { userId: admin.id, role: admin.role };
  const item = await createStockedItem({ franchiseId: a.id, qty: 10, category: 'FINISHED_GOOD' });
  const create = () => Legacy.createTransfer({ fromBranchId: a.id, toBranchId: b.id, initiatedBy: admin.id,
    items: [{ inventoryItemId: item.id, quantity: 4 }] });
  const cancelled = await create();
  await Legacy.updateTransferStatus(cancelled.id, 'CANCELLED', actor);
  await assert.rejects(Legacy.updateTransferStatus(cancelled.id, 'SHIPPED', actor));
  const t = await create();
  await Transfers.dispatchTransfer(t.id, actor);
  await assert.rejects(Legacy.updateTransferStatus(t.id, 'CANCELLED', actor));
  const receive = (n: number) => Transfers.completeTransfer(t.id, actor, { [t.items[0].id]: n });
  assert.equal((await receive(3)).status, 'SHIPPED');
  assert.equal((await Transfers.getInTransit(b.id)).itemTotals[0].quantity, 1);
  await assert.rejects(receive(3));
  await assert.rejects(receive(5));
  await assert.rejects(Transfers.completeTransfer(t.id, actor));
  assert.equal((await receive(4)).status, 'COMPLETED');
  await assert.rejects(Legacy.updateTransferStatus(t.id, 'SHIPPED', actor));
  const rows = await prisma.inventoryItem.findMany({ where: { sku: item.sku } });
  assert.deepEqual(rows.map(r => r.currentStock).sort(), [4, 6]);
});

test('pending payments match HQ confirmation and a retry never adds a second receipt', async () => {
  const hq = await ensureHq(), branch = await createFranchise();
  const cash = await createAccount(branch.id, 1000), bank = await createAccount(hq.id, 100, 'BANK');
  const order = await prisma.franchiseOrder.create({ data: { orderNumber: uid(), franchiseId: branch.id, totalAmount: 500 } });
  for (const key of ['one', 'one', 'two']) await Orders.recordPayment(order.id, 100, cash.id, 'FA', false, key);
  assert.equal(await balanceOf(cash.id), 800);
  await assert.rejects(Orders.recordPayment(order.id, 100, bank.id, 'HQ', true), /changed/);
  assert.equal(await balanceOf(bank.id), 100);
  const before = await FinanceService.getDayBookReport({ franchiseId: hq.id });
  const confirm = () => Orders.recordPayment(order.id, 200, bank.id, 'HQ', true);
  await confirm();
  await assert.rejects(confirm());
  const after = await FinanceService.getDayBookReport({ franchiseId: hq.id });
  assert.equal(after.totalMoneyIn - before.totalMoneyIn, 200);
  assert.equal(after.openingBalance, before.openingBalance);
  const statement = await FinanceService.getBankStatementData({ accountId: bank.id });
  assert.deepEqual([statement.openingBalance, statement.totalDeposits, statement.closingBalance], [100, 200, 300]);
  assert.equal((await Orders.getOrderById(order.id))?.balanceDue, 300);
});

test('cash and UPI refunds produce different drawer totals', async () => {
  for (const mode of ['CASH', 'UPI'] as const) {
    const branch = await createFranchise();
    const cash = await createAccount(branch.id, 1000), upi = await createAccount(branch.id, 500, 'UPI');
    await prisma.payment.createMany({ data: [
      { paidAmount: 1000, paymentMode: 'CASH', flow: 'IN', accountId: cash.id, entityType: 'CUSTOMER', status: 'PAID', sourceModule: 'POS', linkedDocType: 'DIRECT' },
      { paidAmount: 200, paymentMode: mode, flow: 'OUT', accountId: mode === 'CASH' ? cash.id : upi.id, status: 'PAID', sourceModule: 'POS', linkedDocType: 'DIRECT' },
    ] });
    const close = await POSService.closeDay(branch.id, 'FA', { openingCash: 100, countedCash: 900 });
    assert.equal(close.cashTotal - close.cashRefundTotal! + close.openingCash!, mode === 'CASH' ? 900 : 1100);
    assert.equal(close.netTotal, 800);
  }
});

test('POS customer sale uses the actual UPI receipt mode and leaves unpaid credit unclassified', async () => {
  await ensureHq();
  const branch = await createFranchise(), upi = await createAccount(branch.id, 0, 'UPI');
  const stock = await createStockedItem({ franchiseId: branch.id, category: 'FINISHED_GOOD', qty: 5 });
  await prisma.inventoryItem.update({ where: { id: stock.id }, data: { customerPrice: 100, gstRate: 5 } });
  const product = await prisma.product.create({ data: { name: stock.name, sku: stock.sku, basePrice: 100, taxPercent: 5, productType: 'FINISHED_GOOD', category: 'FINISHED_GOOD' } });
  for (const creditSale of [true, false]) {
    const customer = await prisma.customer.create({ data: { name: uid(), franchiseId: branch.id } });
    await POSService.checkout({
      franchiseId: branch.id, customerId: customer.id, partyType: 'CUSTOMER', partyId: customer.id,
      paymentMode: 'UPI', accountId: upi.id, paidAmount: creditSale ? 0 : 105, creditSale,
      items: [{ productId: product.id, quantity: 1, price: 100, taxPercent: 5 }],
      subTotal: 100, taxAmount: 5, discountAmount: 0, totalAmount: 105,
    });
    const sale = await prisma.customerLedger.findFirstOrThrow({ where: { customerId: customer.id, referenceType: 'SALE' } });
    assert.equal(sale.paymentMode, creditSale ? null : 'UPI');
  }
});
