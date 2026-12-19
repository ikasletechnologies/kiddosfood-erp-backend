/**
 * What a vendor is owed, and which bills that money settles.
 *
 * The vendor ledger is the only record of the balance (sum of its rows). Every
 * bill's settled amount, its status, and its PO's paid / balance / status are
 * derived from the ledger, the payments and the PO advances by
 * syncVendorSettlement. Nothing else may decide that a bill is paid.
 *
 * Imports nothing from the procurement or finance services, so both can use it.
 */

const CENT = 0.01;
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * Makes everything that moves one vendor's money run one after the other. Take
 * it before any PO, GRN or bill row lock (one order everywhere: no deadlocks).
 * NO KEY UPDATE, so ordinary inserts that refer to the vendor do not wait.
 * Returns false when the vendor does not exist.
 */
export async function lockVendor(tx: any, vendorId: string): Promise<boolean> {
  const rows: any[] = await tx.$queryRaw`SELECT id FROM "Vendor" WHERE id = ${vendorId} FOR NO KEY UPDATE`;
  return rows.length > 0;
}

/** lockVendor for the vendor of a purchase order. Returns the vendor id, or null when there is no such order. */
export async function lockVendorOfPO(tx: any, poId: string): Promise<string | null> {
  const po = await tx.procurementOrder.findUnique({ where: { id: poId }, select: { vendorId: true } });
  if (!po) return null;
  await lockVendor(tx, po.vendorId);
  return po.vendorId;
}

/** What we owe the vendor (negative: the vendor holds our money). */
export async function vendorLedgerBalance(tx: any, vendorId: string): Promise<number> {
  const rows = await tx.vendorLedger.groupBy({ by: ['type'], where: { vendorId }, _sum: { amount: true } });
  const of = (type: string) => rows.find((r: any) => r.type === type)?._sum.amount || 0;
  return r2(of('CREDIT') - of('DEBIT'));
}

/** Adds a ledger row with the true balance after it. The caller holds lockVendor. */
export async function postVendorLedger(tx: any, row: { vendorId: string; type: 'CREDIT' | 'DEBIT'; amount: number; [field: string]: any }) {
  const balance = await vendorLedgerBalance(tx, row.vendorId);
  const created = await tx.vendorLedger.create({
    data: { paymentMode: 'CASH', ...row, balanceAfterTransaction: r2(row.type === 'CREDIT' ? balance + row.amount : balance - row.amount) } as any,
  });
  // A row dated before others (a backdated payment or return) changes every balance after it.
  const later = await tx.vendorLedger.findFirst({ where: { vendorId: row.vendorId, createdAt: { gt: created.createdAt } }, select: { id: true } });
  if (!later) return created;
  const rows = await tx.vendorLedger.findMany({ where: { vendorId: row.vendorId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { id: true, type: true, amount: true, balanceAfterTransaction: true, createdAt: true } });
  let running = 0;
  for (const r of rows) {
    running = r2(running + (r.type === 'CREDIT' ? r.amount : -r.amount));
    if (r.createdAt < created.createdAt || Math.abs(r.balanceAfterTransaction - running) < 0.005) continue;
    await tx.vendorLedger.update({ where: { id: r.id }, data: { balanceAfterTransaction: running } });
    if (r.id === created.id) created.balanceAfterTransaction = running;
  }
  return created;
}

/** Value sent back to the vendor, per bill. */
export async function returnedByBill(tx: any, where: { vendorId?: string; invoiceId?: { in: string[] }; vendor?: any }): Promise<Map<string, number>> {
  const rows = await tx.vendorLedger.groupBy({
    by: ['invoiceId'], where: { ...where, ...(where.invoiceId ? {} : { invoiceId: { not: null } }), referenceType: 'RETURN', type: 'DEBIT' }, _sum: { amount: true },
  });
  return new Map(rows.map((r: any) => [r.invoiceId as string, r2(r._sum.amount || 0)]));
}

/** What is still to be paid on one bill. */
export function billOutstanding(bill: { amount: number; advanceApplied?: number | null }, paid: number, returned: number): number {
  return Math.max(0, r2(bill.amount - (bill.advanceApplied || 0) - paid - returned));
}

/** Today's outstanding on one bill, read inside the transaction. */
export async function readBillOutstanding(tx: any, bill: { id: string; amount: number; advanceApplied?: number | null }): Promise<number> {
  const [paid, returned] = await Promise.all([
    tx.payment.aggregate({ where: { vendorInvoiceId: bill.id, status: 'PAID', isCancelled: false }, _sum: { paidAmount: true } }),
    returnedByBill(tx, { invoiceId: { in: [bill.id] } }),
  ]);
  return billOutstanding(bill, paid._sum.paidAmount || 0, returned.get(bill.id) || 0);
}

/**
 * Recomputes the settlement of all the vendor's bills and billed POs from
 * scratch. Safe to call any number of times.
 *
 * A bill is settled, in this order, by: payments made against it, goods sent
 * back from it, the advance kept on its own PO, and last, money of ours the
 * vendor holds that is not kept for any order (an on-account payment, a credit
 * adjustment, a freed advance), oldest bill first. `advanceApplied` on the bill
 * is the sum of the last two.
 */
export async function syncVendorSettlement(tx: any, vendorId: string): Promise<void> {
  const [orders, bills, payments, returned, recognisedRows, balance] = await Promise.all([
    tx.procurementOrder.findMany({
      where: { vendorId, status: { not: 'CANCELLED' } },
      select: { id: true, status: true, totalAmount: true, advanceApplied: true, paid: true, balance: true, paymentStatus: true, shortClosedAt: true },
      orderBy: { createdAt: 'asc' },
    }),
    tx.vendorInvoice.findMany({
      where: { vendorId }, select: { id: true, poId: true, amount: true, advanceApplied: true, status: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    }),
    tx.payment.groupBy({
      by: ['vendorInvoiceId'], where: { vendorInvoice: { vendorId }, status: 'PAID', isCancelled: false }, _sum: { paidAmount: true },
    }),
    returnedByBill(tx, { vendorId }),
    tx.vendorLedger.findMany({ where: { vendorId, referenceType: 'PURCHASE', invoiceId: { not: null } }, select: { invoiceId: true } }),
    vendorLedgerBalance(tx, vendorId),
  ]);

  const paidOn = new Map<string, number>(payments.map((p: any) => [p.vendorInvoiceId, p._sum.paidAmount || 0]));
  const recognised = new Set(recognisedRows.map((r: any) => r.invoiceId));
  const complete = (po: any) => Boolean(po.shortClosedAt) || ['RECEIVED', 'CLOSED'].includes(po.status);

  // 1. Payments, returns and the PO's own advance.
  const rows = bills.map((b: any) => {
    const cash = paidOn.get(b.id) || 0;
    const back = returned.get(b.id) || 0;
    return { bill: b, cash, back, advance: 0, open: Math.max(0, r2(b.amount - cash - back)) };
  });
  const rowsOf = new Map<string, typeof rows>();
  for (const row of rows) rowsOf.set(row.bill.poId, [...(rowsOf.get(row.bill.poId) || []), row]);

  let payable = balance;
  const unbilledAdvance = new Map<string, number>();
  for (const po of orders) {
    let left = po.advanceApplied || 0;
    for (const row of rowsOf.get(po.id) || []) {
      const take = Math.min(left, row.open);
      row.advance = r2(take);
      row.open = r2(row.open - take);
      left = r2(left - take);
    }
    // The part no bill has used is kept for the rest of the order. Once a
    // billed order is complete nothing more will use it: it is free again.
    const kept = complete(po) && rowsOf.has(po.id) ? 0 : left;
    unbilledAdvance.set(po.id, kept);
    if (po.status !== 'CLOSED') payable += kept;
  }

  // 2. Money the vendor holds for no order in particular. A bill that never
  // reached the ledger (old data) is not part of the balance, so what was
  // settled on it is added back and it takes no credit.
  for (const row of rows) if (!recognised.has(row.bill.id)) payable += row.cash + row.back + row.advance;
  const open = rows.filter((row: any) => recognised.has(row.bill.id)).reduce((s: number, row: any) => s + row.open, 0);
  let credit = r2(open - Math.max(0, payable));
  for (const row of rows) {
    if (credit < CENT) break;
    if (!recognised.has(row.bill.id) || row.open <= 0) continue;
    const take = Math.min(credit, row.open);
    row.advance = r2(row.advance + take);
    row.open = r2(row.open - take);
    credit = r2(credit - take);
  }

  // 3. Save what changed.
  for (const { bill, advance, open: left } of rows) {
    const status = left < CENT ? 'PAID' : bill.status === 'PAID' ? 'PENDING' : bill.status;
    if (status === bill.status && Math.abs((bill.advanceApplied || 0) - advance) < CENT / 2) continue;
    await tx.vendorInvoice.update({ where: { id: bill.id }, data: { advanceApplied: advance, status } });
  }
  for (const po of orders) {
    if (['INVOICED', 'PAID'].includes(po.status)) continue; // statuses of an older version, left alone
    const own = rowsOf.get(po.id);
    let paid = po.paid || 0;
    let due = po.balance || 0;
    let status = po.status;
    if (own) {
      const openTotal = r2(own.reduce((s: number, row: any) => s + row.open, 0));
      const backTotal = own.reduce((s: number, row: any) => s + row.back, 0);
      paid = r2((unbilledAdvance.get(po.id) || 0) + own.reduce((s: number, row: any) => s + row.cash + row.advance, 0));
      due = complete(po) ? openTotal : Math.max(openTotal, r2(po.totalAmount - paid - backTotal), 0);
      if (po.status === 'RECEIVED' && openTotal < CENT) status = 'CLOSED';
      if (po.status === 'CLOSED' && openTotal >= CENT) status = 'RECEIVED';
    }
    const paymentStatus = paid < CENT ? 'UNPAID' : due < CENT ? 'PAID' : 'PARTIAL';
    if (status === po.status && paymentStatus === po.paymentStatus && Math.abs(paid - (po.paid || 0)) < CENT / 2 && Math.abs(due - (po.balance || 0)) < CENT / 2) continue;
    await tx.procurementOrder.update({ where: { id: po.id }, data: { paid, balance: due, status, paymentStatus } });
  }
}

/**
 * Posts a completed return to the vendor ledger (DEBIT: we owe less), one row
 * for each bill the goods came in on. Posts nothing a second time. Goods
 * rejected at receipt were never billed, so their return moves no money.
 * The caller holds lockVendor and runs syncVendorSettlement after it.
 */
export async function postPurchaseReturn(tx: any, returnId: string) {
  const pr = await tx.purchaseReturn.findUnique({
    where: { id: returnId },
    include: {
      items: { include: { inventoryBatch: { select: { procurementOrderId: true, goodsReceiptItem: { select: { grnId: true } } } } } },
      procurementOrder: { include: { invoices: { include: { grn: { select: { items: { select: { materialId: true } } } } }, orderBy: { createdAt: 'asc' } } } },
    },
  });
  if (!pr) throw new Error('Purchase Return not found');
  if (pr.returnSource === 'GRN_REJECTION') return pr;

  const goods = Number(pr.taxableValue ?? pr.refundAmount)
    || pr.items.reduce((s: number, i: any) => s + (Number(i.quantity) || 0) * (Number(i.rate) || 0), 0);
  const tax = Number(pr.taxAmount) || (Number(pr.cgst) || 0) + (Number(pr.sgst) || 0) + (Number(pr.igst) || 0);
  const amount = r2(goods + tax);
  if (amount <= 0) return pr;

  const posted = await tx.vendorLedger.findMany({
    where: { vendorId: pr.vendorId, referenceType: 'RETURN', referenceId: { in: [pr.id, pr.returnNumber] } }, select: { amount: true },
  });
  if (posted.length) {
    if (Math.abs(amount - posted.reduce((s: number, r: any) => s + r.amount, 0)) > 0.011) throw new Error('A posted return ledger amount differs from its tax snapshot. An authorised, audited accounting correction is required.');
    return pr;
  }

  // The bill each line came in on: the lot's own receipt, else the order's bill for that material.
  const poBills: any[] = pr.procurementOrder?.invoices || [];
  const valueByBill = new Map<string | null, number>();
  const numberOf = new Map<string, string>(poBills.map(b => [b.id, b.invoiceNumber]));
  for (const item of pr.items) {
    const grnId = item.inventoryBatch?.goodsReceiptItem?.grnId;
    let bill = grnId
      ? await tx.vendorInvoice.findFirst({ where: { grnId, vendorId: pr.vendorId }, select: { id: true, invoiceNumber: true } })
      : poBills.find(b => b.grn?.items.some((g: any) => g.materialId && g.materialId === item.materialId));
    if (!bill && !grnId) bill = poBills[0] || null;
    if (bill) numberOf.set(bill.id, bill.invoiceNumber);
    const key = bill?.id ?? null;
    valueByBill.set(key, (valueByBill.get(key) || 0) + Number(item.totalAmount ?? item.quantity * item.rate));
  }
  const parts = [...valueByBill.entries()];
  const total = parts.reduce((s, [, value]) => s + value, 0);
  let left = amount;
  for (const [index, [invoiceId, value]] of parts.entries()) {
    const share = index === parts.length - 1 ? r2(left) : r2(total > 0 ? (amount * value) / total : 0);
    left = r2(left - share);
    if (share <= 0) continue;
    await postVendorLedger(tx, {
      vendorId: pr.vendorId,
      type: 'DEBIT',
      amount: share,
      sourceModule: 'PROCUREMENT',
      referenceType: 'RETURN',
      referenceId: pr.returnNumber,
      invoiceId: invoiceId || undefined,
      note: `Purchase Return ${pr.returnNumber}${invoiceId ? ` against Purchase Bill ${numberOf.get(invoiceId)}` : ''}: ${pr.reason}`,
      createdAt: pr.createdAt || new Date(),
    });
  }
  return pr;
}
