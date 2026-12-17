/** Units that are counted, not measured: one of any of them is one piece in stock. */
const COUNT_UNITS = ['PC', 'PCS', 'UNIT', 'PACKET', 'BOX', 'NOS'];
const convert = (quantity: number, from: string, to: string): number => require('@businessgroupikasle/erp-units').convertMeasurement(quantity, from, to).toNumber();

/** Refuses an order line whose unit cannot be turned into the item's stock unit. */
export function assertOrderUnit(item: { name: string; unit?: string | null }, unit: string | null | undefined, quantity: number) {
  if (!unit || !item.unit) return;
  const from = unit.toUpperCase();
  const to = item.unit.toUpperCase();
  if (from === to) return;
  const counted = [COUNT_UNITS.includes(from), COUNT_UNITS.includes(to)];
  if (counted[0] && counted[1]) return;
  if (counted[0] || counted[1]) throw new Error(`Unit mismatch for "${item.name}": Cannot convert ${from} to ${to}`);
  try {
    convert(quantity, from, to);
  } catch (e: any) {
    throw new Error(`Unit mismatch for "${item.name}": ${e.message}`);
  }
}

/** A received quantity in the item's stock unit, the same way GRN posting puts it into stock. */
export function toStockQuantity(quantity: number, unit: string | null | undefined, stockUnit: string | null | undefined): number {
  const from = (unit || '').toUpperCase();
  const to = (stockUnit || '').toUpperCase();
  if (!from || !to || from === to || from === 'UNIT' || (COUNT_UNITS.includes(from) && COUNT_UNITS.includes(to))) return quantity;
  return convert(quantity, from, to);
}
