import { Request, Response, NextFunction } from 'express';
import prisma from '../lib/prisma';
import { AppError } from './error.middleware';
import { assertCanActOnFranchise, isSuperAdmin, ActingUser } from '../utils/ownership.util';
import { FranchiseService } from '../modules/franchise/franchise.service';

/**
 * Keeps a franchise login inside its own franchise. A Super Admin passes
 * through every check here unchanged.
 */

type Owner = { franchiseId: string | null } | null;

const employeeOwner = (employee: { user: { franchiseId: string | null } } | null | undefined): Owner =>
  employee ? { franchiseId: employee.user.franchiseId } : null;
const withOwner = { user: { select: { franchiseId: true } } };

/** Franchise of the first of these users that has one (CRM records name people, not franchises). */
async function usersFranchise(...ids: Array<string | null | undefined>): Promise<string | null> {
  for (const id of ids) {
    const user = id ? await prisma.user.findUnique({ where: { id }, select: { franchiseId: true } }) : null;
    if (user?.franchiseId) return user.franchiseId;
  }
  return null;
}

const OWNERS: Record<string, (id: string) => Promise<Owner>> = {
  employee: async id => employeeOwner(await prisma.employee.findUnique({ where: { id }, select: withOwner })),
  leave: async id => employeeOwner((await prisma.leave.findUnique({ where: { id }, select: { employee: { select: withOwner } } }))?.employee),
  payslip: async id => employeeOwner((await prisma.payslip.findUnique({ where: { id }, select: { employee: { select: withOwner } } }))?.employee),
  customer: id => prisma.customer.findUnique({ where: { id }, select: { franchiseId: true } }),
  dealer: id => prisma.dealer.findUnique({ where: { id }, select: { franchiseId: true } }),
  businessPartner: id => prisma.businessPartner.findUnique({ where: { id }, select: { franchiseId: true } }),
  cheque: id => prisma.cheque.findUnique({ where: { id }, select: { franchiseId: true } }),
  waste: id => prisma.wasteEntry.findUnique({ where: { id }, select: { franchiseId: true } }),
  expense: id => prisma.expense.findUnique({ where: { id }, select: { franchiseId: true } }),
  account: id => prisma.account.findUnique({ where: { id }, select: { franchiseId: true } }),
  // Purchasing follows the vendor (see purchase-scope.ts).
  vendor: id => prisma.vendor.findUnique({ where: { id }, select: { franchiseId: true } }),
  purchaseOrder: async id => (await prisma.procurementOrder.findUnique({ where: { id }, select: { vendor: { select: { franchiseId: true } } } }))?.vendor ?? null,
  goodsReceipt: async id => (await prisma.goodsReceipt.findUnique({ where: { id }, select: { procurementOrder: { select: { vendor: { select: { franchiseId: true } } } } } }))?.procurementOrder.vendor ?? null,
  vendorBill: async id => (await prisma.vendorInvoice.findUnique({ where: { id }, select: { vendor: { select: { franchiseId: true } } } }))?.vendor ?? null,
  purchaseReturn: async id => (await prisma.purchaseReturn.findUnique({ where: { id }, select: { vendor: { select: { franchiseId: true } } } }))?.vendor ?? null,
  purchaseRequest: id => prisma.purchaseRequest.findUnique({ where: { id }, select: { franchiseId: true } }),
  material: id => prisma.inventoryItem.findUnique({ where: { id }, select: { franchiseId: true } }),
  delivery: async id => (await prisma.delivery.findUnique({ where: { id }, select: { order: { select: { franchiseId: true } } } }))?.order ?? null,
  lead: async id => {
    const lead = await prisma.lead.findUnique({ where: { id }, select: { creatorId: true, assigneeId: true } });
    return lead && { franchiseId: await usersFranchise(lead.creatorId, lead.assigneeId) };
  },
  form: async id => {
    const form = await prisma.cRMForm.findUnique({ where: { id }, select: { creatorId: true } });
    return form && { franchiseId: await usersFranchise(form.creatorId) };
  },
  quotation: async id => documentOwner(await prisma.quotation.findUnique({ where: { id }, select: DOCUMENT_PARTY })),
  salesOrder: async id => documentOwner(await prisma.salesOrder.findUnique({ where: { id }, select: DOCUMENT_PARTY })),
  proforma: async id => documentOwner(await prisma.proformaInvoice.findUnique({ where: { id }, select: DOCUMENT_PARTY })),
  warehouse: async id => {
    const warehouse = await prisma.warehouse.findUnique({ where: { id }, select: { primaryForFranchises: { select: { id: true } } } });
    return warehouse && { franchiseId: warehouse.primaryForFranchises[0]?.id ?? null };
  },
};

// ─── Estimates, Sales Orders, Proformas ─────────────────────────────────────
// These documents carry no franchise of their own. They belong to the
// franchise of their customer or dealer and, for a walk-in, of the login that
// wrote them.

const DOCUMENT_PARTY = { partyType: true, partyId: true, createdBy: true, customer: { select: { franchiseId: true } } } as const;

export async function documentOwner(doc: { partyType: string | null; partyId: string | null; createdBy: string | null; customer: { franchiseId: string | null } | null } | null): Promise<Owner> {
  if (!doc) return null;
  if (doc.customer) return { franchiseId: doc.customer.franchiseId };
  if (doc.partyType === 'DEALER' && doc.partyId) {
    const dealer = await prisma.dealer.findUnique({ where: { id: doc.partyId }, select: { franchiseId: true } });
    if (dealer) return dealer;
  }
  return { franchiseId: await usersFranchise(doc.createdBy) };
}

/** `where` clause for the documents a login may list; empty for a Super Admin. */
export async function documentScope(user: ActingUser): Promise<Record<string, unknown>> {
  if (isSuperAdmin(user)) return {};
  const franchiseId = user.franchiseId || '__UNASSIGNED__';
  const [dealers, users] = await Promise.all([
    prisma.dealer.findMany({ where: { franchiseId }, select: { id: true } }),
    prisma.user.findMany({ where: { franchiseId }, select: { id: true } }),
  ]);
  return {
    AND: [{
      OR: [
        { customer: { franchiseId } },
        { partyType: 'DEALER', partyId: { in: dealers.map(d => d.id) } },
        { customerId: null, NOT: { partyType: 'DEALER', partyId: { not: null } }, createdBy: { in: users.map(u => u.id) } },
      ],
    }],
  };
}

/** Throws unless the login may use this record. */
export async function assertOwns(user: ActingUser, kind: keyof typeof OWNERS, id: string) {
  if (isSuperAdmin(user)) return;
  const owner = await OWNERS[kind](id);
  if (!owner) throw new AppError('Record not found.', 404);
  await assertCanActOnFranchise(user, owner.franchiseId, String(kind).replace(/[A-Z]/g, c => ` ${c.toLowerCase()}`));
}

// ─── Route guards ───────────────────────────────────────────────────────────

/** 403/404 unless the record named in the URL or body belongs to the login's franchise. */
export const owns = (kind: keyof typeof OWNERS, from: (req: Request) => unknown = req => req.params.id) =>
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = from(req);
      if (!isSuperAdmin((req as any).user) && (typeof id !== 'string' || !id)) throw new AppError(`A ${String(kind)} is required.`, 400);
      await assertOwns((req as any).user, kind, id as string);
      next();
    } catch (error: any) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  };

export const fromBody = (key: string) => (req: Request) => req.body?.[key];

/** The customer or dealer a branch sells to must be its own. */
export const ownParty = async (req: Request, res: Response, next: NextFunction) => {
  const user = (req as any).user as ActingUser;
  if (isSuperAdmin(user)) return next();
  const { partyType } = req.body || {};
  // The counter names a walk-in with a made-up id, not a customer record.
  const [partyId, customerId, dealerId] = [req.body?.partyId, req.body?.customerId, req.body?.dealerId]
    .map(id => (typeof id === 'string' && !/walk[-_ ]?in/i.test(id) ? id : ''));
  try {
    if (partyType === 'DEALER' || (!partyType && dealerId)) {
      if (partyId || dealerId) await assertOwns(user, 'dealer', partyId || dealerId);
    } else if (!partyType || partyType === 'CUSTOMER') {
      if (customerId || partyId) await assertOwns(user, 'customer', customerId || partyId);
    }
    next();
  } catch (error: any) {
    res.status(error.statusCode || 500).json({ error: error.statusCode === 404 ? 'Selected customer or dealer was not found.' : error.message });
  }
};

const PURCHASE_REFS: Record<string, keyof typeof OWNERS> = {
  vendorId: 'vendor', poId: 'purchaseOrder', purchaseOrderId: 'purchaseOrder', procurementOrderId: 'purchaseOrder', referenceId: 'purchaseOrder',
  grnId: 'goodsReceipt', goodsReceiptId: 'goodsReceipt', vendorInvoiceId: 'vendorBill', accountId: 'account', warehouseId: 'warehouse',
};

/** Every vendor, order, receipt, bill, account and warehouse a branch names in a purchase must be its own. */
export const ownPurchaseRefs = async (req: Request, res: Response, next: NextFunction) => {
  const user = (req as any).user as ActingUser;
  if (isSuperAdmin(user)) return next();
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const parts = [body, body.advancePayment, ...(Array.isArray(body.items) ? body.items : [])].filter(p => p && typeof p === 'object');
    const seen = new Set<string>();
    for (const part of parts) {
      for (const [key, kind] of Object.entries(PURCHASE_REFS)) {
        const id = part[key];
        if (id === undefined || id === null || id === '' || seen.has(`${kind}:${id}`)) continue;
        if (typeof id !== 'string') throw new AppError(`Invalid ${key}.`, 400);
        seen.add(`${kind}:${id}`);
        await assertOwns(user, kind, id);
      }
    }
    if ('franchiseId' in body) body.franchiseId = user.franchiseId;
    next();
  } catch (error: any) {
    res.status(error.statusCode || 500).json({ error: error.message });
  }
};

/** A franchise login always asks for, and writes to, its own franchise. */
export const ownFranchiseOnly = (req: Request, _res: Response, next: NextFunction) => {
  const user = (req as any).user as ActingUser;
  if (!isSuperAdmin(user)) {
    const franchiseId = user.franchiseId || '__UNASSIGNED__';
    req.query.franchiseId = franchiseId;
    if (req.body && typeof req.body === 'object' && 'franchiseId' in req.body) req.body.franchiseId = franchiseId;
  }
  next();
};

/**
 * Management reports take a branch id or nothing for every branch. HQ's branch
 * filter also sends 'hq' and 'all'. GST reports read those words themselves.
 */
export const reportBranch = async (req: Request, _res: Response, next: NextFunction) => {
  try {
    if (/^\/(gst|hsn-summary|sac)/.test(req.path)) return next();
    if (req.query.franchiseId === 'all') delete req.query.franchiseId;
    if (req.query.franchiseId === 'hq') {
      const hq = await FranchiseService.getHqFranchiseOrNull();
      if (hq) req.query.franchiseId = hq.id; else delete req.query.franchiseId;
    }
    next();
  } catch (error) { next(error); }
};
