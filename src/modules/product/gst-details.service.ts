import prisma from '../../lib/prisma';
import { writeAuditLog, AuditActor } from '../../lib/audit-log';
import { AppError } from '../../middleware/error.middleware';
import { resolveSkuPriceMaster } from '../../utils/sku-pricing';
import { mrpWarnings, readPricing } from '../sales/sku-price-fields';

/** Rates an item can carry. 12 and 28 stay for items not yet moved to a current slab. */
export const ITEM_GST_RATES = [0, 5, 12, 18, 28, 40];
export const HSN_CODE = /^(\d{4}|\d{6}|\d{8})$/;

type Change = { sku: string; hsnCode?: string; gstRate?: number };

/**
 * HSN code and GST rate of every active item, one row per SKU, and saving many
 * at once. A SKU is one product wherever it is stocked, so HQ's and the
 * branches' stock items and the catalog product always change together.
 * Saved bills keep the tax they were charged.
 */
export class GstDetailsService {
  static async list() {
    const items = await prisma.inventoryItem.findMany({
      where: { isActive: true },
      select: { sku: true, name: true, category: true, hsnCode: true, gstRate: true, franchiseId: true, franchise: { select: { isHQ: true } } },
      orderBy: { name: 'asc' },
    });
    const bySku = new Map<string, (typeof items)[number]>();
    for (const item of items) {
      const isHq = !item.franchiseId || item.franchise?.isHQ;
      if (!bySku.has(item.sku) || isHq) bySku.set(item.sku, item);
    }
    return [...bySku.values()].map(({ sku, name, category, hsnCode, gstRate }) => ({ sku, name, category, hsnCode: hsnCode || '', gstRate }));
  }

  /** All rows are saved, or none. A field left out keeps its value. */
  static async save(input: unknown, actor: AuditActor) {
    if (!Array.isArray(input) || !input.length) throw new AppError('No changes to save.', 400);
    if (input.length > 5000) throw new AppError('Save at most 5000 items at a time.', 400);
    const problems: string[] = [];
    const changes = new Map<string, Change>();
    for (const row of input) {
      const sku = String(row?.sku ?? '').trim();
      const change: Change = { sku };
      if (row?.hsnCode !== undefined) {
        change.hsnCode = String(row.hsnCode).trim();
        if (!HSN_CODE.test(change.hsnCode)) problems.push(`${sku}: HSN code must be 4, 6 or 8 digits`);
      }
      if (row?.gstRate !== undefined) {
        change.gstRate = row.gstRate === null || row.gstRate === '' ? NaN : Number(row.gstRate);
        if (!ITEM_GST_RATES.includes(change.gstRate)) problems.push(`${sku}: GST rate must be one of ${ITEM_GST_RATES.join(', ')}`);
      }
      if (!sku) problems.push('A row has no SKU');
      else if (changes.has(sku)) problems.push(`${sku} is listed twice`);
      else changes.set(sku, change);
    }
    if (problems.length) throw new AppError(problems.slice(0, 10).join('. '), 400);

    return prisma.$transaction(async tx => {
      const items = await tx.inventoryItem.findMany({ where: { sku: { in: [...changes.keys()] } }, select: { sku: true, name: true, hsnCode: true, gstRate: true } });
      const missing = [...changes.keys()].filter(sku => !items.some(i => i.sku === sku));
      if (missing.length) throw new AppError(`No item with SKU ${missing.slice(0, 10).join(', ')}.`, 400);

      let updated = 0;
      const warnings: string[] = [];
      for (const { sku, hsnCode, gstRate } of changes.values()) {
        const copies = items.filter(i => i.sku === sku);
        if (copies.every(i => (hsnCode === undefined || i.hsnCode === hsnCode) && (gstRate === undefined || i.gstRate === gstRate))) continue;
        await tx.inventoryItem.updateMany({ where: { sku }, data: { hsnCode, gstRate } });
        await tx.product.updateMany({ where: { sku }, data: { hsnCode, taxPercent: gstRate } });
        await writeAuditLog(tx, {
          module: 'GST_DETAILS', action: 'UPDATED', recordId: sku, actor,
          oldValue: { hsnCode: copies[0].hsnCode, gstRate: copies[0].gstRate }, newValue: { hsnCode, gstRate },
        });
        updated++;
        // Prices are kept without GST, so a higher rate can push the bill above the MRP.
        const master = gstRate === undefined ? null : await resolveSkuPriceMaster(tx as any, sku);
        if (master && mrpWarnings(readPricing(master), gstRate!).length) warnings.push(copies[0].name);
      }
      return { updated, aboveMrp: warnings };
    }, { timeout: 60000 });
  }
}
