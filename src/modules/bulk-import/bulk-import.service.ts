/**
 * Excel/CSV import of sale invoices and recipes. The screen sends the file's
 * rows as text; rows with the same Invoice No / Recipe Name form one document.
 * Every document is saved through the same service as its own screen, so prices,
 * GST, ledgers and validations are identical. `dryRun` checks without saving.
 */
import prisma from '../../lib/prisma';
import { AppError } from '../../middleware/error.middleware';
import { canonicalState } from '../../utils/gst-tax.util';
import { FinanceService, resolveInvoiceDate } from '../finance/finance.service';
import { FranchiseService } from '../franchise/franchise.service';
import { convertQty, normalizeUnit } from '../recipes/formulation.service';
import { matchMaterial, matchRecipe, MaterialRef } from '../recipes/recipe-import.matcher';
import { RecipeService } from '../recipes/recipe.service';

export type ImportRow = { row: number } & Record<string, unknown>;
export type ImportStatus = 'ready' | 'created' | 'duplicate' | 'invalid';
export interface ImportResult { ref: string; rows: number[]; status: ImportStatus; summary?: string; total?: number; message?: string }
type Options = { dryRun: boolean; actor?: any };

const MAX_ROWS = 1000;
const text = (v: unknown) => (v === undefined || v === null ? '' : String(v).trim());
const key = (v: unknown) => text(v).toLowerCase().replace(/\s+/g, ' ');
const phoneKey = (v: unknown) => text(v).replace(/\D/g, '').slice(-10);

/** A number typed as "1,250" or "₹1250"; undefined when blank. */
function number(v: unknown, label: string, row: number): number | undefined {
  const raw = text(v).replace(/₹|rs\.?|,|\s/gi, '').replace(/%$/, '');
  if (!raw) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new AppError(`Row ${row}: ${label} "${text(v)}" is not a valid number.`, 400);
  return n;
}
function positive(v: unknown, label: string, row: number): number {
  const n = number(v, label, row);
  if (!n) throw new AppError(`Row ${row}: ${label} must be more than 0.`, 400);
  return n;
}

/** A detail of the whole document: may be on its first row only, but rows must not disagree. */
function shared(rows: ImportRow[], field: string, label: string): string {
  const filled = rows.filter(r => text(r[field]));
  const other = filled.find(r => key(r[field]) !== key(filled[0][field]));
  if (other) throw new AppError(`Row ${other.row}: ${label} "${text(other[field])}" is different from "${text(filled[0][field])}" on row ${filled[0].row}.`, 400);
  return filled.length ? text(filled[0][field]) : '';
}

function group(rows: unknown, field: string): Map<string, ImportRow[]> {
  if (!Array.isArray(rows) || !rows.length) throw new AppError('The file has no rows to import.', 400);
  if (rows.length > MAX_ROWS) throw new AppError(`Import at most ${MAX_ROWS} rows at a time.`, 400);
  const groups = new Map<string, ImportRow[]>();
  for (const r of rows as ImportRow[]) groups.set(key(r?.[field]), [...(groups.get(key(r?.[field])) || []), r]);
  return groups;
}

async function eachDocument(groups: Map<string, ImportRow[]>, field: string, label: string, run: (ref: string, rows: ImportRow[]) => Promise<Omit<ImportResult, 'ref' | 'rows'>>) {
  const results: ImportResult[] = [];
  for (const [id, rows] of groups) {
    const ref = text(rows[0]?.[field]);
    const base = { ref, rows: rows.map(r => Number(r.row)) };
    try {
      if (!id) throw new AppError(`${label} is missing.`, 400);
      results.push({ ...base, ...(await run(ref, rows)) });
    } catch (error: any) {
      results.push({ ...base, status: 'invalid', message: error?.message || 'Could not be imported.' });
    }
  }
  return results;
}

const PARTY_TYPES: Record<string, 'CUSTOMER' | 'DEALER' | 'FRANCHISE'> = { '': 'CUSTOMER', customer: 'CUSTOMER', dealer: 'DEALER', franchise: 'FRANCHISE' };
type Party = { id: string; name: string; phone: string | null };

function findParty(parties: Party[], name: string, phone: string, type: string): Party {
  const label = type.toLowerCase();
  if (!name && !phone) throw new AppError('Party Name or Phone is required.', 400);
  if (phone) {
    if (phoneKey(phone).length !== 10) throw new AppError(`Phone "${phone}" must have 10 digits.`, 400);
    const found = parties.filter(p => phoneKey(p.phone) === phoneKey(phone));
    if (!found.length) throw new AppError(`No ${label} with phone ${phone}. Add the ${label} first.`, 400);
    if (found.length > 1) throw new AppError(`More than one ${label} has phone ${phone}.`, 400);
    if (name && key(found[0].name) !== key(name)) throw new AppError(`Phone ${phone} belongs to "${found[0].name}", not "${name}".`, 400);
    return found[0];
  }
  const found = parties.filter(p => key(p.name) === key(name));
  if (!found.length) throw new AppError(`No ${label} named "${name}". Add the ${label} first.`, 400);
  if (found.length > 1) throw new AppError(`More than one ${label} is named "${name}". Enter the Phone too.`, 400);
  return found[0];
}

export class BulkImportService {
  /** HQ sale invoices. Like the invoice screen, stock leaves when the goods are dispatched. */
  static async salesInvoices(rows: unknown, { dryRun, actor }: Options): Promise<ImportResult[]> {
    const groups = group(rows, 'invoiceNo');
    const hq = await FranchiseService.getHqFranchiseOrNull();
    if (!hq) throw new AppError('No HQ franchise is configured.', 400);
    const [customers, dealers, franchises, products] = await Promise.all([
      prisma.customer.findMany({ where: { OR: [{ franchiseId: null }, { franchiseId: hq.id }] }, select: { id: true, name: true, phone: true } }),
      prisma.dealer.findMany({ where: { franchiseId: hq.id, status: 'ACTIVE' }, select: { id: true, name: true, phone: true } }),
      prisma.franchise.findMany({ where: { isHQ: false, status: 'ACTIVE' }, select: { id: true, name: true, contactNum: true } }),
      prisma.product.findMany({ where: { isActive: true, productType: 'FINISHED_GOOD', sku: { not: null } }, select: { id: true, name: true, sku: true } }),
    ]);
    const parties: Record<string, Party[]> = { CUSTOMER: customers, DEALER: dealers, FRANCHISE: franchises.map(f => ({ id: f.id, name: f.name, phone: f.contactNum })) };
    const bySku = new Map(products.map(p => [key(p.sku), p]));

    return eachDocument(groups, 'invoiceNo', 'Invoice No', async (ref, lines) => {
      if (await prisma.order.findFirst({ where: { invoiceNum: { equals: ref, mode: 'insensitive' } }, select: { id: true } })) {
        return { status: 'duplicate', message: 'This invoice number is already in the ERP. Skipped.' };
      }
      // A number ahead of the ERP's own series would block the invoice that reaches it.
      if (/^INV-\d{4}-\d+$/i.test(ref)) throw new AppError(`"${ref}" looks like the ERP's own numbering. Use another number, e.g. OLD-${ref.split('-').pop()}.`, 400);

      const typed = shared(lines, 'partyType', 'Party Type');
      const partyType = PARTY_TYPES[key(typed)];
      if (!partyType) throw new AppError(`Party Type "${typed}" must be Customer, Dealer or Franchise.`, 400);
      const party = findParty(parties[partyType], shared(lines, 'partyName', 'Party Name'), shared(lines, 'phone', 'Phone'), partyType);

      const state = shared(lines, 'placeOfSupply', 'Place of Supply');
      if (state && !canonicalState(state)) throw new AppError(`Place of Supply "${state}" is not a state.`, 400);
      const paymentType = (shared(lines, 'paymentType', 'Payment Type') || 'Cash').toUpperCase();
      if (!['CASH', 'CREDIT'].includes(paymentType)) throw new AppError(`Payment Type "${paymentType}" must be Cash or Credit.`, 400);
      const receivedAmount = number(shared(lines, 'receivedAmount', 'Received Amount'), 'Received Amount', lines[0].row) ?? 0;
      if (paymentType === 'CREDIT' && receivedAmount) throw new AppError('A Credit invoice cannot have a Received Amount.', 400);

      const items = lines.map(l => {
        const sku = text(l.sku);
        if (!sku) throw new AppError(`Row ${l.row}: SKU is missing.`, 400);
        const product = bySku.get(key(sku));
        if (!product) throw new AppError(`Row ${l.row}: no finished good with SKU "${sku}".`, 400);
        const discountPct = number(l.discountPct, 'Discount %', l.row);
        if (discountPct !== undefined && discountPct > 100) throw new AppError(`Row ${l.row}: Discount % cannot be more than 100.`, 400);
        return {
          productId: product.id, productName: product.name, quantity: positive(l.quantity, 'Quantity', l.row), unit: 'PC',
          ...(discountPct === undefined ? {} : { discountPct }),
          expectedRate: number(l.price, 'Price', l.row),
        };
      });

      const invoice: any = await FinanceService.createInvoice({
        franchiseId: hq.id, partyType, partyId: party.id, customerId: partyType === 'CUSTOMER' ? party.id : undefined,
        items, invoiceNumber: ref, invoicedAt: resolveInvoiceDate(shared(lines, 'invoiceDate', 'Invoice Date')),
        stateOfSupply: state || undefined, paymentType, paymentMode: 'CASH', receivedAmount,
        deliveryCharge: number(shared(lines, 'deliveryCharge', 'Delivery Charge'), 'Delivery Charge', lines[0].row) ?? 0,
        roundOffEnabled: true, notes: shared(lines, 'notes', 'Notes') || undefined,
        deferFulfillment: true, pendingAllocationConfirmed: true, dryRun,
        actor, createdBy: actor?.fullName || actor?.email || 'Bulk import',
      });
      return { status: dryRun ? 'ready' : 'created', total: invoice.finalAmount, summary: `${party.name} · ${items.length} item${items.length > 1 ? 's' : ''} · received ₹${receivedAmount}` };
    });
  }

  /** New recipes with their reference formulation. An existing recipe is never changed. */
  static async recipes(rows: unknown, { dryRun, actor }: Options): Promise<ImportResult[]> {
    const groups = group(rows, 'recipeName');
    const hq = await FranchiseService.getHqFranchiseOrNull();
    const [existing, categories, materials] = await Promise.all([
      prisma.recipe.findMany({ select: { id: true, name: true } }),
      prisma.recipeCategory.findMany(),
      prisma.inventoryItem.findMany({
        where: { isActive: true, category: { notIn: ['FINISHED_GOOD'] }, OR: [{ franchiseId: null }, ...(hq ? [{ franchiseId: hq.id }] : [])] },
        select: { id: true, name: true, unit: true, sku: true },
      }),
    ]);
    const unitOf = (raw: unknown, allowed: string[], label: string, row: number) => {
      const u = key(raw).replace(/[^a-z]/g, '');
      const unit = ({ gram: 'G', grams: 'G', gm: 'G', gms: 'G', kgs: 'KG', kilogram: 'KG', litre: 'L', litres: 'L', liter: 'L', ltr: 'L', pc: 'PCS', nos: 'PCS', piece: 'PCS', pieces: 'PCS' } as Record<string, string>)[u] || u.toUpperCase();
      if (!allowed.includes(unit)) throw new AppError(`Row ${row}: ${label} "${text(raw)}" must be one of ${allowed.join(', ')}.`, 400);
      return unit;
    };

    return eachDocument(groups, 'recipeName', 'Recipe Name', async (name, lines) => {
      if (matchRecipe(name, existing).length) return { status: 'duplicate', message: 'A recipe with this name already exists. Skipped, not changed.' };
      const typedCategory = shared(lines, 'category', 'Category');
      if (!typedCategory) throw new AppError('Category is missing.', 400);
      const saved = categories.find(c => key(c.name) === key(typedCategory));
      const first = lines[0].row;
      const yieldQty = positive(shared(lines, 'yieldQty', 'Yield Qty'), 'Yield Qty', first);
      const yieldUnit = unitOf(shared(lines, 'yieldUnit', 'Yield Unit'), ['KG', 'G', 'L', 'ML', 'PCS', 'BOX'], 'Yield Unit', first);
      const minutes = number(shared(lines, 'durationMinutes', 'Duration'), 'Duration (Minutes)', first);

      const notes: string[] = saved ? [] : [`New category "${typedCategory}"`];
      const used = new Map<string, number>();
      const items = lines.map(l => {
        const source = text(l.ingredient);
        if (!source) throw new AppError(`Row ${l.row}: Ingredient is missing.`, 400);
        const material = BulkImportService.ingredient(source, materials, l.row);
        if (used.has(material.id)) throw new AppError(`Row ${l.row}: "${material.name}" is already on row ${used.get(material.id)}.`, 400);
        used.set(material.id, l.row);
        if (key(material.name) !== key(source) && key(material.sku) !== key(source)) notes.push(`"${source}" = ${material.name}`);
        const quantity = positive(l.quantity, 'Quantity', l.row);
        const unit = unitOf(l.unit, ['KG', 'G', 'L', 'ML', 'PCS'], 'Unit', l.row);
        try { convertQty(1, normalizeUnit(unit), material.unit); } catch {
          throw new AppError(`Row ${l.row}: "${material.name}" is stocked in ${material.unit}; ${unit} cannot be converted to it.`, 400);
        }
        return { inventoryItemId: material.id, quantity, unit };
      });

      if (!dryRun) {
        if (!saved) categories.push(await RecipeService.createCategory(typedCategory));
        await RecipeService.saveSimplifiedRecipe({
          name, category: saved?.name || typedCategory, instructions: shared(lines, 'instructions', 'Instructions') || undefined,
          ingredientIds: items.map(i => i.inventoryItemId), formulation: { yieldQty, yieldUnit, items },
          estimatedDurationMinutes: minutes === undefined ? null : Math.round(minutes),
        }, actor?.userId);
      } else shared(lines, 'instructions', 'Instructions');
      existing.push({ id: '', name }); // "Idli Podi" and "Idli-Podi" in one file are the same recipe
      return {
        status: dryRun ? 'ready' : 'created',
        summary: `${saved?.name || typedCategory} · makes ${yieldQty} ${yieldUnit} · ${items.length} ingredient${items.length > 1 ? 's' : ''}`,
        message: notes.join('; ') || undefined,
      };
    });
  }

  /** By SKU, exact name, or a known alias/plural. A guess from similar spelling is offered, never used. */
  private static ingredient(source: string, materials: MaterialRef[], row: number): MaterialRef {
    const bySku = materials.find(m => m.sku && key(m.sku) === key(source));
    if (bySku) return bySku;
    const match = matchMaterial(source, materials);
    const found = ['EXACT', 'ALIAS'].includes(match.confidence) && materials.find(m => m.id === match.inventoryItemId);
    if (found) return found;
    if (match.confidence === 'AMBIGUOUS') throw new AppError(`Row ${row}: "${source}" matches more than one raw material (${match.candidates.slice(0, 3).map(c => c.name).join(', ')}). Use its SKU.`, 400);
    const hint = match.candidates.slice(0, 3).map(c => c.name).join(', ');
    throw new AppError(`Row ${row}: raw material "${source}" was not found.${hint ? ` Did you mean: ${hint}?` : ' Add it to Raw Materials first.'}`, 400);
  }
}
