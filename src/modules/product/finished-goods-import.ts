/** Pure rules for the Finished Goods price list import (see ProductService.bulkCreateFinishedGoods). */

export type FinishedGoodImportRow = {
  category?: string;
  name: string;
  size?: string;
  unit?: string;
  gstPercent?: number;
  /** Customer price, excluding GST. */
  sellingPrice?: number;
  dealerPrice?: number;
  /** Local franchise price. */
  franchisePrice?: number;
  upcountryFranchisePrice?: number;
  /** Always including GST. */
  mrp?: number;
};

type ImportedPrices = Partial<Record<'customerPrice' | 'dealerPrice' | 'franchisePrice' | 'upcountryFranchisePrice' | 'mrp', number>>;

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * The prices a row sets, excluding GST except MRP (how the ERP stores them),
 * rounded to the paisa. Blank and 0 both mean "not in the file" and are left out.
 * With an MRP but no selling price, the customer pays the MRP: the customer
 * price is the MRP less GST, so billing adds the tax back up to the MRP.
 */
export function importRowPrices(row: FinishedGoodImportRow, taxPercent: number, channelPricesIncludeGst: boolean): ImportedPrices {
  const read = (value: unknown, label: string): number | undefined => {
    if (value === undefined || value === null || value === '') return undefined;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${label} must be a valid amount`);
    return n === 0 ? undefined : n;
  };
  const withoutGst = (n: number) => n / (1 + taxPercent / 100);
  const channel = (value: unknown, label: string) => {
    const n = read(value, label);
    return n === undefined ? undefined : round2(channelPricesIncludeGst ? withoutGst(n) : n);
  };

  const mrp = read(row.mrp, 'MRP');
  const selling = read(row.sellingPrice, 'Selling price');
  const prices: ImportedPrices = {
    customerPrice: selling !== undefined ? round2(selling) : mrp !== undefined ? round2(withoutGst(mrp)) : undefined,
    dealerPrice: channel(row.dealerPrice, 'Dealer price'),
    franchisePrice: channel(row.franchisePrice, 'Local franchise price'),
    upcountryFranchisePrice: channel(row.upcountryFranchisePrice, 'Upcountry franchise price'),
    mrp: mrp === undefined ? undefined : round2(mrp),
  };
  return Object.fromEntries(Object.entries(prices).filter(([, v]) => v !== undefined));
}

const nameKey = (s: string) => s.trim().replace(/\s+/g, ' ').toUpperCase();
// "COLD PRESSED OILS" and "Cold pressed oil" are the same category.
const categoryKey = (s?: string | null) => (s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/S$/, '');
// Categories the system fills in itself; they say nothing about the product.
const GENERIC_CATEGORIES = new Set(['', 'FINISHEDGOOD', 'FINISHEDPRODUCT', 'FINISHED', 'AUTOMATEDSYNC']);

/**
 * Whether a product already holding the row's SKU (so the same pack size) is
 * the row's product. Category counts, because the price list uses one name in
 * several categories (foxtail millet noodles and foxtail millet pasta).
 */
export function isSameImportedProduct(existing: { name: string; category?: string | null }, row: { name: string; category?: string | null }): boolean {
  if (nameKey(existing.name) !== nameKey(row.name)) return false;
  const a = categoryKey(existing.category);
  const b = categoryKey(row.category);
  return a === b || GENERIC_CATEGORIES.has(a) || GENERIC_CATEGORIES.has(b);
}

/** FG-KARU-500G, then FG-KARU2-500G, FG-KARU3-500G: the pack size stays last (parseSkuPackSize needs it). */
export function skuCandidate(baseSku: string, size: string, n: number): string {
  if (n <= 1) return baseSku;
  const cut = size ? baseSku.lastIndexOf('-') : -1;
  return cut > 0 ? `${baseSku.slice(0, cut)}${n}${baseSku.slice(cut)}` : `${baseSku}-${n}`;
}
