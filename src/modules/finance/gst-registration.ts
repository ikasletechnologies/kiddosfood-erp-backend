import prisma from '../../lib/prisma';
import { AppError } from '../../middleware/error.middleware';
import { getStateFromGstin, resolveSellerState, splitGstAmount, GstSplit } from '../../utils/gst-tax.util';
import { ActingUser, isSuperAdmin } from '../../utils/ownership.util';
import { FranchiseService } from '../franchise/franchise.service';
import { SettingsService } from '../settings/settings.service';

/**
 * A GST return covers one GSTIN. HQ and every branch have their own (two
 * branches cannot share one, see gstinConflict), so a return is drawn from
 * the books of exactly one of them.
 *
 * HQ billing a branch is therefore a supply between two registrations: output
 * tax for HQ (a B2B row with the branch's GSTIN) and input credit for the
 * branch. The same holds when both GSTINs carry one PAN: the CGST Act treats
 * separately registered places of one legal entity as distinct persons.
 *
 * 'all' adds every registration together for management; it is never a return.
 */
export type GstBooks = {
  all: boolean;
  hqId: string | null;
  /** The branch reported on; null for HQ and for 'all'. */
  branchId: string | null;
  /** `where` on ProcurementOrder: orders billed to this registration. */
  orders: Record<string, any>;
  /** `where` on Vendor, for purchase records without an order. */
  vendors: Record<string, any>;
};

export async function gstBooks(franchiseId?: string | null): Promise<GstBooks> {
  const hqId = (await FranchiseService.getHqFranchiseOrNull())?.id ?? null;
  if (!franchiseId || franchiseId === 'all') return { all: true, hqId, branchId: null, orders: {}, vendors: {} };
  if (franchiseId === 'hq' || franchiseId === hqId) {
    return { all: false, hqId, branchId: null, orders: { OR: [{ franchiseId: null }, ...(hqId ? [{ franchiseId: hqId }] : [])] }, vendors: { franchiseId: null } };
  }
  return { all: false, hqId, branchId: franchiseId, orders: { franchiseId }, vendors: { franchiseId } };
}

/** Which registration a user's GST report is drawn for: a branch its own; HQ its own unless it names one, or 'all'. */
export function gstReportFor(user: ActingUser | undefined, requested: unknown): string {
  if (!isSuperAdmin(user)) {
    if (!user?.franchiseId) throw new AppError('Your account has no branch assigned.', 403);
    return user.franchiseId;
  }
  return typeof requested === 'string' && requested.trim() ? requested.trim() : 'hq';
}

// ─── Parties ────────────────────────────────────────────────────────────────

type SaleParty = { partyType?: string | null; partyId?: string | null; customer?: { name?: string | null; gstNumber?: string | null } | null };
export type GstParty = { name: string; gstin: string | null };

/** Buyer name and GSTIN of each sale: a dealer or branch is not in `customer`. */
export async function gstPartiesFor(sales: SaleParty[]): Promise<(sale: SaleParty) => GstParty> {
  const ids = (type: string) => [...new Set(sales.filter(s => s.partyType === type && s.partyId).map(s => s.partyId as string))];
  const [dealers, franchises] = await Promise.all([
    prisma.dealer.findMany({ where: { id: { in: ids('DEALER') } }, select: { id: true, name: true, gstNumber: true } }),
    prisma.franchise.findMany({ where: { id: { in: ids('FRANCHISE') } }, select: { id: true, name: true, gstNumber: true } }),
  ]);
  const byKey = new Map<string, { name: string; gstNumber: string | null }>([...dealers.map(d => [`DEALER:${d.id}`, d] as const), ...franchises.map(f => [`FRANCHISE:${f.id}`, f] as const)]);
  return sale => {
    const party = byKey.get(`${sale.partyType}:${sale.partyId}`) || sale.customer;
    return { name: party?.name || 'Cash Customer', gstin: party?.gstNumber?.trim() || null };
  };
}

// ─── HQ's bills to branches, seen from the branch ───────────────────────────

export type InwardSupply = { id: string; invoiceNumber: string; date: Date; vendorName: string; vendorGstin: string; placeOfSupply: string; taxableValue: number; totalTax: number; totalAmount: number; status: string } & Pick<GstSplit, 'cgst' | 'sgst' | 'igst'>;

async function hqSupplier() {
  const profile: any = await SettingsService.getCompanyProfile();
  return { name: profile?.name || profile?.companyName || 'Head Office', gstin: profile?.gstin || profile?.gstNumber || '—', state: await resolveSellerState(null) };
}

/** HQ's final invoices to the branch: its purchases from HQ. */
export async function inwardFromHq(books: GstBooks, finalSale: Record<string, any>): Promise<InwardSupply[]> {
  if (!books.all && !books.branchId) return [];
  const sales = await prisma.order.findMany({
    where: { AND: [finalSale, { partyType: 'FRANCHISE', partyId: books.branchId ?? { not: null }, status: { not: 'REFUNDED' } }] },
    orderBy: { createdAt: 'desc' },
  });
  if (!sales.length) return [];
  const hq = await hqSupplier();
  return sales.filter(s => s.franchiseId !== s.partyId).map(s => {
    const { cgst, sgst, igst } = splitGstAmount(s.taxAmount || 0, s.stateOfSupply, hq.state);
    return {
      id: s.id, invoiceNumber: s.invoiceNum || s.id, date: s.createdAt, vendorName: hq.name, vendorGstin: hq.gstin, placeOfSupply: s.stateOfSupply || '—',
      taxableValue: s.subTotal || 0, totalTax: s.taxAmount || 0, totalAmount: s.totalAmount || 0, status: s.status, cgst, sgst, igst,
    };
  });
}

// ─── Credit notes ───────────────────────────────────────────────────────────

export type GstNote = { number: string; date: Date; partyName: string; gstin: string; taxableValue: number; cgst: number; sgst: number; igst: number; taxAmount: number; customerId: string | null };

/**
 * Credit notes of the registration. `issued` reduce its output tax. `received`
 * are HQ's on goods a branch sent back: they reverse the branch's input credit.
 * ReturnOrder.franchiseId is the party for a branch's return but the seller for
 * others, so the seller is read from the document being returned.
 */
export async function creditNotesOf(books: GstBooks, dateFilter: Record<string, any>): Promise<{ issued: GstNote[]; received: GstNote[] }> {
  const rows = await prisma.returnOrder.findMany({
    // APPROVED and COMPLETED (refunded) both count: paying the refund out must not drop the note.
    where: { status: { in: ['APPROVED', 'COMPLETED'] }, taxAmount: { not: null }, ...dateFilter },
    include: {
      customer: true, dealer: true, franchise: true, franchiseOrder: { select: { franchiseId: true } },
      posOrder: { select: { franchiseId: true, partyType: true, partyId: true } }, salesOrder: { select: { partyType: true, partyId: true } },
    },
    orderBy: { createdAt: 'desc' },
  });
  const issued: GstNote[] = [];
  const received: GstNote[] = [];
  let hq: Awaited<ReturnType<typeof hqSupplier>> | undefined;
  for (const r of rows) {
    const sale = r.posOrder ?? r.salesOrder;
    const branchParty = r.franchiseOrder?.franchiseId ?? (sale?.partyType === 'FRANCHISE' ? sale.partyId : null);
    const seller = r.posOrder?.franchiseId ?? (branchParty ? books.hqId : r.franchiseId ?? r.customer?.franchiseId ?? r.dealer?.franchiseId ?? books.hqId);
    const note = {
      number: r.returnNumber, date: r.createdAt, customerId: r.customerId,
      taxableValue: r.taxableValue || 0, cgst: r.cgst || 0, sgst: r.sgst || 0, igst: r.igst || 0, taxAmount: r.taxAmount || 0,
    };
    const sellerBranch = seller === books.hqId ? null : seller;
    if (books.all || sellerBranch === books.branchId) {
      const party = r.customer ?? r.dealer ?? (branchParty ? r.franchise : null);
      issued.push({ ...note, partyName: party?.name || 'Cash Customer', gstin: party?.gstNumber || '—' });
    }
    if (branchParty && branchParty !== seller && (books.all || branchParty === books.branchId)) {
      hq ??= await hqSupplier();
      received.push({ ...note, partyName: hq.name, gstin: hq.gstin });
    }
  }
  return { issued, received };
}

/** `where` on PurchaseReturn: the registration's debit notes (completed returns with their tax worked out). */
export function debitNotesWhere(books: GstBooks, dateFilter: Record<string, any>) {
  return {
    status: 'COMPLETED' as const,
    taxAmount: { not: null },
    ...dateFilter,
    ...(books.all ? {} : { OR: [{ procurementOrder: books.orders }, { procurementOrderId: null, vendor: books.vendors }] }),
  };
}

export const sumNotes = (notes: Array<{ taxableValue?: number | null; cgst?: number | null; sgst?: number | null; igst?: number | null; taxAmount?: number | null; totalTax?: number }>) =>
  notes.reduce<{ taxableValue: number; cgst: number; sgst: number; igst: number; taxAmount: number }>((s, n) => ({
    taxableValue: s.taxableValue + (n.taxableValue || 0), cgst: s.cgst + (n.cgst || 0), sgst: s.sgst + (n.sgst || 0), igst: s.igst + (n.igst || 0),
    taxAmount: s.taxAmount + (n.taxAmount ?? n.totalTax ?? 0),
  }), { taxableValue: 0, cgst: 0, sgst: 0, igst: 0, taxAmount: 0 });

// ─── Registrations ──────────────────────────────────────────────────────────

/** Why a GSTIN cannot be saved, or null: two registrations with one GSTIN would file each other's sales. `owner`: the branch, 'new', or 'hq'. */
export async function gstinConflict(gstin: string | null | undefined, owner: string): Promise<string | null> {
  const wanted = gstin?.trim().toUpperCase();
  if (!wanted) return null;
  const taken = await prisma.franchise.findFirst({ where: { isHQ: false, gstNumber: { equals: wanted, mode: 'insensitive' }, id: { not: owner } }, select: { name: true } });
  if (taken) return `GSTIN ${wanted} is already used by ${taken.name}. Each branch files under its own GSTIN.`;
  if (owner === 'hq' || owner === (await FranchiseService.getHqFranchiseOrNull())?.id) return null;
  const profile: any = await SettingsService.getCompanyProfile();
  return [profile?.gstin, profile?.gstNumber].some((g: any) => typeof g === 'string' && g.trim().toUpperCase() === wanted)
    ? `GSTIN ${wanted} is the head office's. Enter the branch's own GSTIN.` : null;
}

/** The registrations a user can draw returns for, with how HQ's bills to each are taxed. */
export async function gstRegistrations(user: ActingUser | undefined) {
  const [hq, branches] = await Promise.all([
    hqSupplier(),
    prisma.franchise.findMany({ where: { isHQ: false, OR: [{ status: { not: 'DELETED' as any } }, { gstNumber: { not: null } }] }, select: { id: true, name: true, gstNumber: true, status: true }, orderBy: { name: 'asc' } }),
  ]);
  const hqGstin = hq.gstin === '—' ? null : hq.gstin;
  const rows = branches.map(b => {
    const gstin = b.gstNumber?.trim() || null;
    const sameEntity = !!gstin && !!hqGstin && gstin.slice(2, 12) === hqGstin.slice(2, 12);
    return {
      franchiseId: b.id, name: b.name, gstin, state: getStateFromGstin(gstin), statutory: !!gstin,
      hqSupply: !gstin ? 'UNREGISTERED' : sameEntity ? 'DISTINCT_PERSON' : 'SEPARATE_ENTITY',
      note: !gstin ? 'No GSTIN is saved for this branch, so this is not a GST return. Add the GSTIN in Franchise Management.'
        : sameEntity ? 'Same PAN as the head office, separate GSTIN: goods from HQ are a taxable supply between distinct persons.'
        : 'Separate legal entity: goods from HQ are an ordinary taxable purchase.',
    };
  });
  if (!isSuperAdmin(user)) return rows.filter(r => r.franchiseId === user?.franchiseId);
  return [
    { franchiseId: 'hq', name: hq.name, gstin: hqGstin, state: hq.state, statutory: !!hqGstin, hqSupply: null, note: hqGstin ? null : 'No GSTIN is saved in Company Profile, so this is not a GST return.' },
    ...rows,
    { franchiseId: 'all', name: 'All registrations', gstin: null, state: null, statutory: false, hqSupply: null, note: 'Management total of every GSTIN. Not a GST return: file each GSTIN separately.' },
  ];
}
