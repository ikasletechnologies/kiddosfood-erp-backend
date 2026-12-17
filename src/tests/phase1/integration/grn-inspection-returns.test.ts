// Vendor purchase receiving: multiple partial GRNs against one PO, inspection
// (accepted / rejected), accepted-only stock, linked GRN-rejection returns and
// their lifecycle, replacement deliveries, duplicate / concurrent submissions,
// permissions and reconciliation. Spec scenario: Sugar 100 kg, Oil 50 L.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, ensureHq, createUser, createFranchise, tokenFor, startServer, call, createStockedItem, uid } from '../helpers/fixtures';
import prisma from '../../../lib/prisma';
import { ProcurementService } from '../../../modules/procurement/procurement.service';
import { GRNService } from '../../../modules/grn/grn.service';
import { InventoryService } from '../../../modules/inventory/inventory.service';
import { purchaseBusinessDate } from '../../../modules/procurement/purchase-dates';

requireTestDatabase();

let srv: { base: string; close: () => Promise<void> };
let sa: any, fa: any, vendor: any, warehouse: any;
const exp = new Date(Date.now() + 180 * 86400000).toISOString();

before(async () => {
  await ensureHq();
  const fr = await createFranchise('F');
  sa = await createUser('SUPER_ADMIN', null);
  fa = await createUser('FRANCHISE_ADMIN', fr.id);
  vendor = await prisma.vendor.create({ data: { name: `Grocer ${uid()}`, contact: '0', status: 'ACTIVE', state: 'Kerala' } });
  const wname = `Main WH ${uid()}`;
  warehouse = await prisma.warehouse.create({ data: { name: wname, nameKey: wname.toLowerCase() } });
  srv = await startServer();
});
after(async () => { await srv?.close(); });

const token = () => tokenFor(sa);
const receive = (poId: string, body: any) => call(srv.base, 'POST', `/api/purchase-orders/${poId}/grns`, token(), body);
const summary = async (poId: string) => (await call(srv.base, 'GET', `/api/purchase-orders/${poId}/summary`, token())).body;
const returnStep = (id: string, body: any, who = sa) => call(srv.base, 'PATCH', `/api/purchase/returns/${id}`, tokenFor(who), body);
const stockOf = (itemId: string) => InventoryService.computeStock(itemId);

async function sugarOilPO() {
  const sugar = await createStockedItem({ franchiseId: null, qty: 0, category: 'RAW_MATERIAL' });
  const oil = await createStockedItem({ franchiseId: null, qty: 0, category: 'RAW_MATERIAL' });
  const po = await ProcurementService.createPurchaseOrder({
    vendorId: vendor.id,
    expectedDeliveryDate: purchaseBusinessDate(),
    items: [
      { inventoryItemId: sugar.id, quantity: 100, price: 40, gstRate: 0, unit: 'PC' },
      { inventoryItemId: oil.id, quantity: 50, price: 150, gstRate: 0, unit: 'PC' },
    ],
  } as any);
  const lineOf = (materialId: string) => po.poItems.find((p: any) => p.inventoryItemId === materialId)!.id;
  return { po, sugar, oil, sugarLine: lineOf(sugar.id), oilLine: lineOf(oil.id) };
}
const inspect = (poItemId: string, delivered: number, rejected: number, reason = 'Damaged packaging', extra: Record<string, unknown> = {}) => ({
  poItemId, receivedQty: delivered, acceptedQty: delivered - rejected, rejectedQty: rejected,
  ...(rejected > 0 ? { rejectionReason: reason } : {}), expDate: exp, warehouseId: warehouse.id, ...extra,
});
const lineOf = (s: any, poItemId: string) => s.lines.find((l: any) => l.poItemId === poItemId);

test('Tests 1-3, 10: two partial GRNs, accepted-only stock, linked returns, PO reconciliation', async () => {
  const { po, sugar, oil, sugarLine, oilLine } = await sugarOilPO();

  // ── Day 1: GRN-001 — Sugar 40 (35/5), Oil 20 (18/2) ──
  const d1 = await receive(po.id, {
    idempotencyKey: `day1-${uid()}`, vendorReference: 'DC-1001', notes: 'Day 1 truck', receivedAt: new Date().toISOString(),
    items: [inspect(sugarLine, 40, 5, 'Wet sugar', { inspectionNotes: '2 bags wet' }), inspect(oilLine, 20, 2, 'Leaking cans')],
  });
  assert.equal(d1.status, 201, JSON.stringify(d1.body));
  const grn1 = d1.body.grn;
  assert.equal(grn1.status, 'COMPLETED');
  assert.equal(grn1.vendorReference, 'DC-1001');
  assert.equal(grn1.createdById, sa.id);
  assert.equal(await stockOf(sugar.id), 35, 'only accepted sugar enters stock');
  assert.equal(await stockOf(oil.id), 18, 'only accepted oil enters stock');

  let s = d1.body.summary;
  assert.deepEqual(
    [lineOf(s, sugarLine).deliveredQty, lineOf(s, sugarLine).acceptedQty, lineOf(s, sugarLine).rejectedQty, lineOf(s, sugarLine).pendingQty],
    [40, 35, 5, 60]);
  assert.deepEqual(
    [lineOf(s, oilLine).deliveredQty, lineOf(s, oilLine).acceptedQty, lineOf(s, oilLine).rejectedQty, lineOf(s, oilLine).pendingQty],
    [20, 18, 2, 30]);
  assert.equal(s.status, 'PARTIALLY_RECEIVED');
  assert.equal(lineOf(s, sugarLine).returnPendingQty, 5);

  // Linked return: PO, GRN, vendor, lines with PO line, GRN line, qty and reason.
  const ret1 = await prisma.purchaseReturn.findUniqueOrThrow({ where: { goodsReceiptId: grn1.id }, include: { items: true } });
  assert.equal(ret1.procurementOrderId, po.id);
  assert.equal(ret1.vendorId, vendor.id);
  assert.equal(ret1.returnSource, 'GRN_REJECTION');
  assert.equal(ret1.status, 'PENDING', 'created as return pending — not yet physically returned');
  assert.equal(ret1.createdById, sa.id);
  const r1Sugar = ret1.items.find(i => i.poItemId === sugarLine)!;
  const r1Oil = ret1.items.find(i => i.poItemId === oilLine)!;
  assert.deepEqual([r1Sugar.quantity, r1Sugar.reason], [5, 'Wet sugar']);
  assert.deepEqual([r1Oil.quantity, r1Oil.reason], [2, 'Leaking cans']);
  assert.ok(r1Sugar.grnItemId && r1Oil.grnItemId, 'linked to the GRN lines');

  // Stock movements reference GRN, PO, vendor, warehouse, product, user; accepted qty only.
  const mv1 = await prisma.stockMovement.findMany({ where: { referenceType: 'GOODS_RECEIPT', referenceId: grn1.id } });
  assert.equal(mv1.length, 2);
  const sugarMv = mv1.find(m => m.itemId === sugar.id)!;
  assert.equal(sugarMv.quantity, 35);
  assert.equal(sugarMv.movementType, 'PURCHASE_IN');
  assert.equal(sugarMv.warehouseId, warehouse.id);
  assert.equal(sugarMv.createdBy, sa.id);
  assert.match(sugarMv.note || '', new RegExp(`GRN ${grn1.grnNumber} / PO ${po.poNumber} / Vendor ${vendor.name}`));

  const grn1Snapshot = await prisma.goodsReceiptItem.findMany({ where: { grnId: grn1.id }, orderBy: { id: 'asc' } });

  // ── Day 2: GRN-002 — Sugar 60 (58/2), Oil 30 (29/1) ──
  const d2 = await receive(po.id, { idempotencyKey: `day2-${uid()}`, items: [inspect(sugarLine, 60, 2, 'Torn bag'), inspect(oilLine, 30, 1, 'Dented can')] });
  assert.equal(d2.status, 201, JSON.stringify(d2.body));
  const grn2 = d2.body.grn;
  assert.notEqual(grn2.id, grn1.id);
  assert.notEqual(grn2.grnNumber, grn1.grnNumber);
  assert.deepEqual(await prisma.goodsReceiptItem.findMany({ where: { grnId: grn1.id }, orderBy: { id: 'asc' } }), grn1Snapshot, 'GRN-001 unchanged');
  assert.equal(await stockOf(sugar.id), 93);
  assert.equal(await stockOf(oil.id), 47);

  s = d2.body.summary;
  const sl = lineOf(s, sugarLine), ol = lineOf(s, oilLine);
  assert.deepEqual([sl.orderedQty, sl.deliveredQty, sl.acceptedQty, sl.rejectedQty, sl.pendingQty, sl.returnPendingQty], [100, 100, 93, 7, 0, 7]);
  assert.deepEqual([ol.orderedQty, ol.deliveredQty, ol.acceptedQty, ol.rejectedQty, ol.pendingQty, ol.returnPendingQty], [50, 50, 47, 3, 0, 3]);
  assert.equal(s.status, 'RECEIVED', 'fully received although returns are still pending');
  assert.equal(s.receiptStatus, 'FULLY_RECEIVED');
  assert.equal(s.canReceive, false);
  assert.equal(s.grns.length, 2);
  assert.equal(s.returns.length, 2, 'one return per GRN, both kept');
  const ret2 = await prisma.purchaseReturn.findUniqueOrThrow({ where: { goodsReceiptId: grn2.id }, include: { items: true } });
  assert.deepEqual(ret2.items.map(i => i.quantity).sort(), [1, 2]);

  // PO quantities never edited.
  const lines = await prisma.procurementOrderItem.findMany({ where: { poId: po.id } });
  assert.deepEqual(lines.map(l => l.quantity).sort((a, b) => a - b), [50, 100]);

  // Test 10: inventory reconciliation — movements = accepted on the PO's GRNs.
  const grnIds = [grn1.id, grn2.id];
  const mvSum = await prisma.stockMovement.aggregate({ where: { referenceType: 'GOODS_RECEIPT', referenceId: { in: grnIds } }, _sum: { quantity: true } });
  const accSum = await prisma.goodsReceiptItem.aggregate({ where: { grnId: { in: grnIds } }, _sum: { acceptedQty: true } });
  assert.equal(mvSum._sum.quantity, 140);
  assert.equal(accSum._sum.acceptedQty, 140);
  assert.equal(await prisma.inventoryBatch.count({ where: { goodsReceiptItem: { grnId: { in: grnIds } } } }), 4, 'one lot per accepted GRN line');
});

test('validation: accepted + rejected = delivered, positive, reason required, over-receipt (Tests 5, 13)', async () => {
  const { po, sugarLine } = await sugarOilPO();
  const bad = async (item: any, re: RegExp) => {
    const r = await receive(po.id, { items: [item] });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.match(r.body.error, re);
  };
  await bad({ poItemId: sugarLine, receivedQty: 10, acceptedQty: 7, rejectedQty: 2, rejectionReason: 'x', expDate: exp }, /accepted \+ rejected must equal/);
  await bad({ poItemId: sugarLine, receivedQty: 0, expDate: exp }, /greater than zero/);
  await bad({ poItemId: sugarLine, receivedQty: -5, expDate: exp }, /greater than zero|negative/);
  await bad({ poItemId: sugarLine, receivedQty: 10, rejectedQty: 12, rejectionReason: 'x', expDate: exp }, /between 0 and the received/);
  await bad({ poItemId: sugarLine, receivedQty: 10, rejectedQty: 3, expDate: exp }, /rejection reason/);
  await bad({ poItemId: sugarLine, receivedQty: 101, expDate: exp }, /cannot exceed pending quantity/);
  const rep = await receive(po.id, { items: [{ poItemId: sugarLine, receivedQty: 5, receiptType: 'REPLACEMENT', expDate: exp }] });
  assert.equal(rep.status, 409, 'no replacement owed');
  assert.match(rep.body.error, /No replacement is pending/);
  assert.equal(await prisma.goodsReceipt.count({ where: { poId: po.id } }), 0, 'nothing created');
});

test('Test 4: duplicate submission (same key, sequential and concurrent) creates one GRN, one stock movement, one return', async () => {
  const { po, sugar, sugarLine } = await sugarOilPO();
  const body = { idempotencyKey: `dup-${uid()}`, items: [inspect(sugarLine, 30, 3)] };
  const [a, b] = await Promise.all([receive(po.id, body), receive(po.id, body)]);
  const c = await receive(po.id, body);
  assert.deepEqual([a.status, b.status].sort(), [200, 201]);
  assert.equal(c.status, 200);
  assert.equal(c.body.duplicate, true);
  assert.equal(new Set([a.body.grn.id, b.body.grn.id, c.body.grn.id]).size, 1);
  assert.equal(await prisma.goodsReceipt.count({ where: { poId: po.id } }), 1);
  assert.equal(await prisma.stockMovement.count({ where: { referenceType: 'GOODS_RECEIPT', referenceId: a.body.grn.id } }), 1);
  assert.equal(await prisma.purchaseReturn.count({ where: { procurementOrderId: po.id } }), 1);
  assert.equal(await stockOf(sugar.id), 27);
  // The same key cannot be reused on another PO.
  const other = await sugarOilPO();
  assert.equal((await receive(other.po.id, { ...body, items: [inspect(other.sugarLine, 1, 0)] })).status, 409);
});

test('Test 7: concurrent GRNs cannot over-receive the remaining quantity', async () => {
  const { po, sugar, sugarLine } = await sugarOilPO();
  assert.equal((await receive(po.id, { items: [inspect(sugarLine, 60, 0)] })).status, 201);
  const [a, b] = await Promise.all([
    receive(po.id, { idempotencyKey: `c1-${uid()}`, items: [inspect(sugarLine, 30, 0)] }),
    receive(po.id, { idempotencyKey: `c2-${uid()}`, items: [inspect(sugarLine, 30, 0)] }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [201, 400]);
  assert.equal(await stockOf(sugar.id), 90);
  assert.equal(lineOf(await summary(po.id), sugarLine).pendingQty, 10);
});

test('Test 6: cancellation follows the existing rule — drafts only, no stock or return effect', async () => {
  const { po, sugar, sugarLine } = await sugarOilPO();
  const draft = await receive(po.id, { post: false, items: [inspect(sugarLine, 20, 4)] });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  assert.equal(draft.body.grn.status, 'PENDING');
  assert.equal(lineOf(draft.body.summary, sugarLine).pendingQty, 100, 'a draft does not consume the balance');
  const cancel = await call(srv.base, 'PATCH', `/api/grn/${draft.body.grn.id}/cancel`, token(), { reason: 'Entered by mistake' });
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
  assert.equal(await stockOf(sugar.id), 0);
  assert.equal(await prisma.purchaseReturn.count({ where: { procurementOrderId: po.id } }), 0);
  assert.equal((await call(srv.base, 'PATCH', `/api/grn/${draft.body.grn.id}/cancel`, token(), { reason: 'again' })).status, 409, 'no double cancel');

  const posted = await receive(po.id, { items: [inspect(sugarLine, 20, 0)] });
  assert.equal((await call(srv.base, 'PATCH', `/api/grn/${posted.body.grn.id}/cancel`, token(), { reason: 'too late' })).status, 409, 'posted GRNs are not cancellable');
  assert.equal(await stockOf(sugar.id), 20);
});

test('Test 8: return lifecycle — dispatch, acknowledgement, credit and replacement resolution', async () => {
  const { po, sugar, oil, sugarLine, oilLine } = await sugarOilPO();
  const d1 = await receive(po.id, { items: [inspect(sugarLine, 100, 5, 'Wet'), inspect(oilLine, 50, 2, 'Leak')] });
  assert.equal(d1.status, 201, JSON.stringify(d1.body));
  assert.equal(d1.body.summary.status, 'RECEIVED');
  const ret = await prisma.purchaseReturn.findUniqueOrThrow({ where: { goodsReceiptId: d1.body.grn.id } });

  // Cannot skip steps, cannot cancel a GRN rejection return.
  assert.equal((await returnStep(ret.id, { status: 'RETURNED_TO_VENDOR' })).status, 409);
  assert.equal((await returnStep(ret.id, { status: 'COMPLETED' })).status, 409);
  assert.equal((await returnStep(ret.id, { status: 'CANCELLED' })).status, 400);
  assert.equal((await returnStep(ret.id, { status: 'BOGUS' })).status, 400);

  let r = await returnStep(ret.id, { status: 'APPROVED' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(r.body.approvedAt);
  assert.equal((await returnStep(ret.id, { status: 'APPROVED' })).status, 409, 'no duplicate transition');
  r = await returnStep(ret.id, { status: 'RETURNED_TO_VENDOR', dispatchedAt: new Date().toISOString(), dispatchReference: 'LR-55' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.dispatchReference, 'LR-55');
  r = await returnStep(ret.id, { status: 'VENDOR_ACKNOWLEDGED' });
  assert.equal(r.status, 200);
  assert.ok(r.body.vendorAcknowledgedAt);
  r = await returnStep(ret.id, { status: 'REPLACEMENT_PENDING' });
  assert.equal(r.status, 200);
  assert.equal(r.body.resolution, 'REPLACEMENT');

  let s = await summary(po.id);
  assert.equal(s.status, 'RECEIVED', 'replacement does not reopen the order balance');
  assert.equal(lineOf(s, sugarLine).pendingQty, 0);
  assert.equal(lineOf(s, sugarLine).replacementPendingQty, 5);
  assert.equal(lineOf(s, oilLine).replacementPendingQty, 2);
  assert.equal(s.canReceive, false);
  assert.equal(s.canReceiveReplacement, true);
  assert.equal((await returnStep(ret.id, { status: 'COMPLETED' })).status, 409, 'replacement not received yet');

  // Order GRN is still refused; replacement GRN over the owed qty is refused.
  assert.equal((await receive(po.id, { items: [inspect(sugarLine, 1, 0)] })).status, 409);
  assert.equal((await receive(po.id, { receiptType: 'REPLACEMENT', items: [inspect(sugarLine, 6, 0)] })).status, 400);

  // Partial replacement: sugar 5 arrives (1 rejected again) -> return still open for oil.
  const rep1 = await receive(po.id, { receiptType: 'REPLACEMENT', items: [inspect(sugarLine, 5, 1, 'Wet again')] });
  assert.equal(rep1.status, 201, JSON.stringify(rep1.body));
  assert.equal(await stockOf(sugar.id), 99, '95 + 4 replacement accepted');
  assert.equal((await prisma.purchaseReturn.findUniqueOrThrow({ where: { id: ret.id } })).status, 'REPLACEMENT_PENDING');
  const rep1Return = await prisma.purchaseReturn.findUniqueOrThrow({ where: { goodsReceiptId: rep1.body.grn.id }, include: { items: true } });
  assert.equal(rep1Return.items[0].quantity, 1, 'rejected replacement unit gets its own return');

  // Oil replacement 2 -> original return completes automatically.
  const rep2 = await receive(po.id, { receiptType: 'REPLACEMENT', items: [inspect(oilLine, 2, 0)] });
  assert.equal(rep2.status, 201, JSON.stringify(rep2.body));
  const done = await prisma.purchaseReturn.findUniqueOrThrow({ where: { id: ret.id }, include: { items: true } });
  assert.equal(done.status, 'COMPLETED');
  assert.ok(done.completedAt);
  assert.deepEqual(done.items.map(i => i.replacementReceivedQty).sort(), [2, 5]);
  assert.equal(await stockOf(oil.id), 50);

  s = await summary(po.id);
  assert.equal(lineOf(s, sugarLine).replacementPendingQty, 0);
  assert.equal(lineOf(s, sugarLine).returnCompletedQty, 5);
  assert.equal(lineOf(s, sugarLine).returnPendingQty, 1, 'the re-rejected replacement unit');
  assert.equal(lineOf(s, sugarLine).deliveredQty, 100, 'replacements never inflate the order delivery');
  assert.equal(lineOf(s, sugarLine).replacementReceivedQty, 5);

  // Credit resolution on the second return; non-financial (never billed).
  const ledgerBefore = await prisma.vendorLedger.count({ where: { vendorId: vendor.id, referenceType: 'RETURN' } });
  for (const body of [{ status: 'APPROVED' }, { status: 'RETURNED_TO_VENDOR' }, { status: 'CREDIT_PENDING' }, { status: 'COMPLETED', creditNoteRef: 'CN-77' }]) {
    const res = await returnStep(rep1Return.id, body);
    assert.equal(res.status, 200, JSON.stringify(res.body));
  }
  const credited = await prisma.purchaseReturn.findUniqueOrThrow({ where: { id: rep1Return.id } });
  assert.deepEqual([credited.status, credited.resolution, credited.creditNoteRef], ['COMPLETED', 'CREDIT', 'CN-77']);
  assert.equal(await prisma.vendorLedger.count({ where: { vendorId: vendor.id, referenceType: 'RETURN' } }), ledgerBefore, 'no ledger effect');
  assert.equal(await stockOf(sugar.id), 99, 'returning rejected goods never deducts stock');
});

test('Test 9: permissions — a franchise admin cannot post GRNs, move returns or see them on an HQ order', async () => {
  const { po, sugarLine } = await sugarOilPO();
  assert.equal((await call(srv.base, 'POST', `/api/purchase-orders/${po.id}/grns`, tokenFor(fa), { items: [inspect(sugarLine, 10, 0)] })).status, 403);
  const ok = await receive(po.id, { items: [inspect(sugarLine, 10, 1)] });
  const ret = await prisma.purchaseReturn.findUniqueOrThrow({ where: { goodsReceiptId: ok.body.grn.id } });
  assert.equal((await returnStep(ret.id, { status: 'APPROVED' }, fa)).status, 403);
  assert.deepEqual((await call(srv.base, 'GET', `/api/purchase/returns?procurementOrderId=${po.id}`, tokenFor(fa))).body, []);
  assert.equal((await call(srv.base, 'GET', `/api/purchase-orders/${po.id}/summary`, tokenFor(fa))).status, 403);
});

test('GRN details and PO history expose linked returns, lots and creator', async () => {
  const { po, sugarLine } = await sugarOilPO();
  const d1 = await receive(po.id, { items: [inspect(sugarLine, 10, 2, 'Lumpy')] });
  const detail = await call(srv.base, 'GET', `/api/grn/${d1.body.grn.id}`, token());
  assert.equal(detail.status, 200);
  assert.ok(detail.body.purchaseReturn?.returnNumber);
  assert.equal(detail.body.createdByName, sa.fullName);
  assert.ok(detail.body.items[0].inventoryBatch?.batchNumber, 'stock lot reference');
  const s = await summary(po.id);
  assert.equal(s.grns[0].purchaseReturn.id, detail.body.purchaseReturn.id);
  assert.equal(s.returns[0].goodsReceipt.grnNumber, d1.body.grn.grnNumber);
  const list = await call(srv.base, 'GET', `/api/purchase/returns?procurementOrderId=${po.id}`, token());
  assert.equal(list.body.length, 1);
  assert.equal(list.body[0].goodsReceipt.id, d1.body.grn.id);
});
