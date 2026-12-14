/**
 * Purchase Order receipt (fulfilment) state, per PO line.
 *
 * Single source of truth for "how much of this PO line was delivered,
 * accepted, rejected, returned and is still to come". Used by GRN creation,
 * GRN posting, short-close and the PO summary / pending-items APIs.
 *
 * Every physical delivery is one GRN. Each GRN line is either
 *   ORDER        delivered against the original PO quantity, or
 *   REPLACEMENT  replacing goods rejected earlier (only when the vendor agreed
 *                to replace them: GRN-rejection return resolution REPLACEMENT).
 *
 * Per PO line, over POSTED GRNs (COMPLETED, or REJECTED = fully rejected):
 *   deliveredQty  = received on ORDER lines (accepted + rejected)
 *   acceptedQty   = accepted on all lines (what entered stock)
 *   rejectedQty   = rejected on all lines (never entered stock)
 *   receivedQty   = deliveredQty capped at orderedQty (stored on the PO line)
 *   pendingQty    = orderedQty - deliveredQty   (0 once short-closed)
 *
 * Rejected goods are delivered goods: they do NOT reopen the PO delivery
 * balance. Their return is tracked on the GRN-rejection purchase return:
 *   returnPendingQty       rejected qty on returns not yet COMPLETED
 *   returnCompletedQty     rejected qty on COMPLETED returns
 *   replacementPendingQty  qty the vendor still owes as replacement
 *                          (returns in REPLACEMENT_PENDING) - kept separate
 *                          from pendingQty so it is never double counted.
 *
 * Draft (PENDING) GRNs do not consume anything; they are reported as
 * draftQty, and posting re-validates under the row locks.
 */
import { isPOReceiptEligible } from './po-receipt-status';

const EPS = 0.0001;
const round = (n: number) => Number(n.toFixed(4));

export const GRN_RECEIPT_TYPES = ['ORDER', 'REPLACEMENT'] as const;
export type GRNReceiptType = typeof GRN_RECEIPT_TYPES[number];

export interface POLineFulfilment {
  poItemId: string;
  materialId: string | null;
  productId: string | null;
  itemName: string | null;
  unit: string;
  orderedQty: number;
  deliveredQty: number;          // delivered against the order (accepted + rejected)
  acceptedQty: number;           // accepted into stock (all receipt types)
  rejectedQty: number;           // rejected at inspection (all receipt types)
  receivedQty: number;           // deliveredQty capped at orderedQty
  pendingQty: number;            // remaining to deliver against the order
  returnPendingQty: number;      // rejected qty whose return is not resolved yet
  returnCompletedQty: number;    // rejected qty on completed returns
  returnedQty: number;           // legacy alias of returnCompletedQty
  replacementDueQty: number;     // rejected qty the vendor agreed to replace
  replacementReceivedQty: number;// replacement delivered (REPLACEMENT GRN lines)
  replacementPendingQty: number; // replacement still owed
  draftQty: number;              // ORDER qty on draft GRNs, not yet posted
  draftReplacementQty: number;   // REPLACEMENT qty on draft GRNs
}

export interface POFulfilment {
  po: any;
  lines: POLineFulfilment[];
  totals: {
    orderedQty: number; deliveredQty: number; receivedQty: number; pendingQty: number; acceptedQty: number; rejectedQty: number;
    returnPendingQty: number; returnCompletedQty: number; replacementPendingQty: number; draftQty: number;
  };
  shortClosed: boolean;
  shortClosedQty: number;
  fullyReceived: boolean;
  replacementPending: boolean;
}

/** Statuses the receipt flow may move forward (never DRAFT/CLOSED/CANCELLED/billing states). */
const RECEIPT_PROGRESS_STATUSES = ['PENDING_APPROVAL', 'APPROVED', 'ORDERED', 'SENT', 'PARTIALLY_RECEIVED'];
/** GRN statuses whose quantities are final (posted or fully rejected). */
const POSTED_GRN_STATUSES = ['COMPLETED', 'REJECTED'];

/**
 * Row-level locks for a receipt against a PO: the PO row first, then every
 * PO line in id order (a stable order, so concurrent lockers cannot deadlock).
 * Must be taken before pendingQty is read for validation. Re-entrant within
 * the same transaction. Returns false when the PO does not exist.
 */
export async function lockPOForReceipt(tx: any, poId: string): Promise<boolean> {
  const locked: any[] = await tx.$queryRaw`SELECT id FROM "ProcurementOrder" WHERE id = ${poId} FOR UPDATE`;
  if (!locked.length) return false;
  await tx.$queryRaw`SELECT id FROM "ProcurementOrderItem" WHERE "poId" = ${poId} ORDER BY id FOR UPDATE`;
  return true;
}

/**
 * Resolve which PO line a GRN line belongs to: its poItemId when set, else
 * (legacy rows written before poItemId existed) the first PO line with the
 * same material.
 */
export function resolvePOLine<T extends { id: string; inventoryItemId: string | null }>(
  poItems: T[], grnItem: { poItemId?: string | null; materialId?: string | null }
): T | undefined {
  if (grnItem.poItemId) return poItems.find(p => p.id === grnItem.poItemId);
  if (!grnItem.materialId) return undefined;
  return poItems.find(p => p.inventoryItemId === grnItem.materialId);
}

export function normalizeReceiptType(value: unknown): GRNReceiptType {
  const v = String(value || 'ORDER').toUpperCase();
  return v === 'REPLACEMENT' ? 'REPLACEMENT' : 'ORDER';
}

export async function computePOFulfilment(tx: any, poId: string, opts: { excludeGrnId?: string } = {}): Promise<POFulfilment | null> {
  const po = await tx.procurementOrder.findUnique({
    where: { id: poId },
    include: { vendor: { select: { id: true, name: true } }, poItems: { include: { inventoryItem: { select: { name: true, unit: true } } } } }
  });
  if (!po) return null;
  // Stable line order (the order lines were created in has no timestamp).
  const poItems: any[] = [...po.poItems].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const [grnItems, rejectionReturns] = await Promise.all([
    tx.goodsReceiptItem.findMany({
      where: {
        grn: {
          poId,
          status: { in: [...POSTED_GRN_STATUSES, 'PENDING'] },
          ...(opts.excludeGrnId ? { id: { not: opts.excludeGrnId } } : {})
        }
      },
      select: { poItemId: true, materialId: true, receivedQty: true, acceptedQty: true, rejectedQty: true, receiptType: true, grn: { select: { status: true } } }
    }),
    tx.purchaseReturn.findMany({
      where: { procurementOrderId: poId, returnSource: 'GRN_REJECTION', status: { not: 'CANCELLED' } },
      select: { status: true, resolution: true, items: { select: { poItemId: true, materialId: true, itemName: true, quantity: true, replacementReceivedQty: true } } }
    })
  ]);

  const zero = () => ({ delivered: 0, accepted: 0, rejected: 0, replacementReceived: 0, draft: 0, draftReplacement: 0, returnPending: 0, returnCompleted: 0, replacementDue: 0, replacementPending: 0 });
  const acc = new Map<string, ReturnType<typeof zero>>();
  for (const p of poItems) acc.set(p.id, zero());

  for (const gi of grnItems) {
    const line = resolvePOLine(poItems, gi);
    if (!line) continue;
    const a = acc.get(line.id)!;
    const replacement = normalizeReceiptType(gi.receiptType) === 'REPLACEMENT';
    if (POSTED_GRN_STATUSES.includes(gi.grn.status)) {
      a.accepted += gi.acceptedQty || 0;
      a.rejected += gi.rejectedQty || 0;
      if (replacement) a.replacementReceived += gi.receivedQty || 0;
      else a.delivered += gi.receivedQty || 0;
    } else if (replacement) {
      a.draftReplacement += gi.receivedQty || 0;
    } else {
      a.draft += gi.receivedQty || 0;
    }
  }

  // Return lines: by PO line id, else material, else (legacy) line name.
  const lineByName = new Map<string, string>();
  for (const p of poItems) {
    const key = (p.itemName || p.inventoryItem?.name || '').toLowerCase().trim();
    if (key && !lineByName.has(key)) lineByName.set(key, p.id);
  }
  const lineForReturnItem = (it: any): string | undefined =>
    (it.poItemId && acc.has(it.poItemId) ? it.poItemId : undefined)
    || (it.materialId ? poItems.find(p => p.inventoryItemId === it.materialId)?.id : undefined)
    || lineByName.get((it.itemName || '').toLowerCase().trim());
  for (const r of rejectionReturns) {
    for (const it of r.items) {
      const lineId = lineForReturnItem(it);
      if (!lineId) continue;
      const a = acc.get(lineId)!;
      const qty = it.quantity || 0;
      if (r.status === 'COMPLETED') a.returnCompleted += qty;
      else a.returnPending += qty;
      if (r.resolution === 'REPLACEMENT') {
        a.replacementDue += qty;
        if (r.status === 'REPLACEMENT_PENDING') a.replacementPending += Math.max(0, qty - (it.replacementReceivedQty || 0));
      }
    }
  }

  const shortClosed = Boolean(po.shortClosedAt);
  let shortClosedQty = 0;
  const lines: POLineFulfilment[] = poItems.map(p => {
    const a = acc.get(p.id)!;
    const ordered = p.quantity || 0;
    const received = Math.min(ordered, a.delivered);
    const open = Math.max(0, ordered - a.delivered);
    if (shortClosed) shortClosedQty += open;
    return {
      poItemId: p.id,
      materialId: p.inventoryItemId,
      productId: p.productId || null,
      itemName: p.itemName || p.inventoryItem?.name || null,
      unit: p.unit || p.inventoryItem?.unit || 'UNIT',
      orderedQty: round(ordered),
      deliveredQty: round(a.delivered),
      acceptedQty: round(a.accepted),
      rejectedQty: round(a.rejected),
      receivedQty: round(received),
      pendingQty: shortClosed ? 0 : round(open < EPS ? 0 : open),
      returnPendingQty: round(a.returnPending),
      returnCompletedQty: round(a.returnCompleted),
      returnedQty: round(a.returnCompleted),
      replacementDueQty: round(a.replacementDue),
      replacementReceivedQty: round(a.replacementReceived),
      replacementPendingQty: round(a.replacementPending < EPS ? 0 : a.replacementPending),
      draftQty: round(a.draft),
      draftReplacementQty: round(a.draftReplacement),
    };
  });

  const sum = (k: keyof POLineFulfilment) => round(lines.reduce((s, l) => s + (l[k] as number), 0));
  const totals = {
    orderedQty: sum('orderedQty'),
    deliveredQty: sum('deliveredQty'),
    receivedQty: sum('receivedQty'),
    pendingQty: sum('pendingQty'),
    acceptedQty: sum('acceptedQty'),
    rejectedQty: sum('rejectedQty'),
    returnPendingQty: sum('returnPendingQty'),
    returnCompletedQty: sum('returnCompletedQty'),
    replacementPendingQty: sum('replacementPendingQty'),
    draftQty: sum('draftQty'),
  };
  return {
    po,
    lines,
    totals,
    shortClosed,
    shortClosedQty: round(shortClosedQty),
    fullyReceived: lines.length > 0 && lines.every(l => l.pendingQty <= EPS),
    replacementPending: lines.some(l => l.replacementPendingQty > EPS),
  };
}

/**
 * Persist the receipt state: write receivedQty / pendingQty on every PO line
 * and move the PO status forward:
 *   all lines pending 0           -> RECEIVED (fully received; closed for receipt)
 *   something received, some open -> PARTIALLY_RECEIVED
 *   nothing received              -> unchanged (APPROVED / SENT ...)
 * Only receipt-progress statuses are moved. DRAFT, CANCELLED, CLOSED and
 * billing states are never touched here. CLOSED stays the finance step
 * (fully received AND fully paid), set by the payment paths.
 * Takes the PO + PO-line row locks itself (re-entrant in the caller's tx).
 */
export async function syncPOReceiptState(tx: any, poId: string): Promise<POFulfilment | null> {
  if (!(await lockPOForReceipt(tx, poId))) return null;
  const f = await computePOFulfilment(tx, poId);
  if (!f) return null;

  const stored = new Map<string, any>(f.po.poItems.map((p: any) => [p.id, p]));
  for (const line of f.lines) {
    const cur = stored.get(line.poItemId);
    if (cur && Math.abs((cur.receivedQty || 0) - line.receivedQty) < EPS && Math.abs((cur.pendingQty || 0) - line.pendingQty) < EPS) continue;
    await tx.procurementOrderItem.update({ where: { id: line.poItemId }, data: { receivedQty: line.receivedQty, pendingQty: line.pendingQty } });
  }

  if (RECEIPT_PROGRESS_STATUSES.includes(f.po.status) && !f.shortClosed) {
    const anyReceived = f.lines.some(l => l.deliveredQty > EPS);
    const next = f.fullyReceived ? 'RECEIVED' : anyReceived ? 'PARTIALLY_RECEIVED' : f.po.status;
    if (next !== f.po.status || (f.fullyReceived && !f.po.received)) {
      await tx.procurementOrder.update({ where: { id: poId }, data: { status: next, received: f.fullyReceived } });
      f.po.status = next;
      f.po.received = f.fullyReceived;
    }
  }
  return f;
}

/** Spec-facing PO receipt status, mapped from the existing POStatus values. */
export function poReceiptStatus(status: string): 'DRAFT' | 'SENT' | 'PARTIALLY_RECEIVED' | 'FULLY_RECEIVED' | 'CLOSED' | 'CANCELLED' {
  switch (status) {
    case 'DRAFT': return 'DRAFT';
    case 'PARTIALLY_RECEIVED': return 'PARTIALLY_RECEIVED';
    case 'RECEIVED': case 'INVOICED': case 'PAID': return 'FULLY_RECEIVED';
    case 'CLOSED': return 'CLOSED';
    case 'CANCELLED': return 'CANCELLED';
    default: return 'SENT'; // PENDING_APPROVAL / APPROVED / ORDERED / SENT: issued, awaiting receipt
  }
}

/** Spec-facing GRN status, mapped from the existing GRNStatus values. */
export function grnDisplayStatus(status: string): 'DRAFT' | 'POSTED' | 'CANCELLED' | 'REJECTED' {
  switch (status) {
    case 'COMPLETED': return 'POSTED';
    case 'CANCELLED': return 'CANCELLED';
    case 'REJECTED': return 'REJECTED';
    default: return 'DRAFT';
  }
}

/**
 * Why a PO cannot take a REPLACEMENT GRN, or null when it can. Replacements
 * are a separate obligation: allowed on fully received, closed-for-payment
 * or short-closed POs while the vendor still owes replacement goods.
 */
export function replacementBlockReason(po: { status: string }, replacementPending: boolean): string | null {
  if (po.status === 'CANCELLED') return 'This Purchase Order is cancelled. New GRNs are not allowed.';
  if (po.status === 'DRAFT') return 'This Purchase Order is still a draft. Complete it before receiving goods.';
  if (!replacementPending) return 'No replacement is pending for this Purchase Order. Replacements are owed only for rejected goods whose return is resolved as Replacement.';
  return null;
}

/** Why a PO cannot take a new GRN, or null when it can. */
export function receiptBlockReason(po: { status: string; shortClosedAt?: Date | null }, fullyReceived: boolean): string | null {
  if (po.status === 'CANCELLED') return 'This Purchase Order is cancelled. New GRNs are not allowed.';
  if (po.status === 'CLOSED') return 'This Purchase Order is closed. New GRNs are not allowed.';
  if (po.shortClosedAt) return 'This Purchase Order was short-closed. The undelivered balance was cancelled.';
  if (po.status === 'DRAFT') return 'This Purchase Order is still a draft. Complete it before receiving goods.';
  if (fullyReceived || po.status === 'RECEIVED') return 'All quantities for this Purchase Order have been received.';
  if (!isPOReceiptEligible(po.status)) return `A Purchase Order in status ${po.status} cannot be received.`;
  return null;
}
