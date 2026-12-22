import { AppError } from '../middleware/error.middleware';

// Single source of truth for the selling price applicable to a sales channel.
// Used by the product catalog (what POS search shows and lets you bill) and
// by POS checkout (what is actually charged), so the two can never disagree.
//
// Rule: the channel's own configured price (InventoryItem.customerPrice /
// dealerPrice / franchisePrice) when it is a positive number; otherwise the
// generic base price (InventoryItem.basePrice, then Product.basePrice);
// otherwise null — no valid price, the item cannot be billed. Channel prices
// default to 0 in the schema, which means "not configured", never "free".
// Values are coerced from string/Decimal-like input; NaN, null, undefined and
// non-positive values all count as "not configured".

//
// Upcountry Franchise and White Label are not party types of their own: such a
// party is a Franchise / Customer record carrying a mark (ledger, balances and
// GST follow the record), and the mark selects the price. Those two prices
// never fall back to another price: unset means the item cannot be billed.

export type SellingChannel = 'CUSTOMER' | 'DEALER' | 'FRANCHISE' | 'UPCOUNTRY_FRANCHISE' | 'WHITE_LABEL';
export type BasePartyType = 'CUSTOMER' | 'DEALER' | 'FRANCHISE';

const MARKED_CHANNELS = {
  UPCOUNTRY_FRANCHISE: { key: 'upcountryFranchisePrice', label: 'Upcountry Franchise price' },
  WHITE_LABEL: { key: 'whiteLabelCost', label: 'White Label Cost' },
} as const;

/** The price list a party buys from, read from its own record (never the client). */
export async function resolvePartyChannel(tx: any, partyType: BasePartyType, partyId?: string | null): Promise<SellingChannel> {
  if (partyId && partyType === 'FRANCHISE') {
    const party = await tx.franchise.findUnique({ where: { id: partyId }, select: { isUpcountry: true } });
    if (party?.isUpcountry) return 'UPCOUNTRY_FRANCHISE';
  }
  if (partyId && partyType === 'CUSTOMER') {
    const party = await tx.customer.findUnique({ where: { id: partyId }, select: { isWhiteLabel: true } });
    if (party?.isWhiteLabel) return 'WHITE_LABEL';
  }
  return partyType;
}

/** Upcountry Franchise / White Label lines need their own price; other channels keep their fallback. */
export function assertChannelPrice(channel: SellingChannel, price: number | null | undefined, productName?: string | null): void {
  if ((channel === 'UPCOUNTRY_FRANCHISE' || channel === 'WHITE_LABEL') && !(Number(price) > 0)) {
    throw new AppError(`"${productName || 'This product'}" has no ${MARKED_CHANNELS[channel].label}. Set it in Set Price before billing this party.`, 400);
  }
}

type PriceSource = {
  basePrice?: unknown;
  customerPrice?: unknown;
  dealerPrice?: unknown;
  franchisePrice?: unknown;
  upcountryFranchisePrice?: unknown;
  whiteLabelCost?: unknown;
} | null | undefined;

const positive = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};

export function resolveSellingPrice(
  channel: SellingChannel,
  inventoryItem: PriceSource,
  product: { basePrice?: unknown } | null | undefined
): number | null {
  if (channel === 'UPCOUNTRY_FRANCHISE' || channel === 'WHITE_LABEL') return positive(inventoryItem?.[MARKED_CHANNELS[channel].key]);
  const channelPrice =
    channel === 'DEALER' ? inventoryItem?.dealerPrice :
    channel === 'FRANCHISE' ? inventoryItem?.franchisePrice :
    inventoryItem?.customerPrice;
  return positive(channelPrice) ?? positive(inventoryItem?.basePrice) ?? positive(product?.basePrice);
}

export function resolveSellingPrices(
  inventoryItem: PriceSource,
  product: { basePrice?: unknown } | null | undefined
): Record<SellingChannel, number | null> {
  return {
    CUSTOMER: resolveSellingPrice('CUSTOMER', inventoryItem, product),
    DEALER: resolveSellingPrice('DEALER', inventoryItem, product),
    FRANCHISE: resolveSellingPrice('FRANCHISE', inventoryItem, product),
    UPCOUNTRY_FRANCHISE: resolveSellingPrice('UPCOUNTRY_FRANCHISE', inventoryItem, product),
    WHITE_LABEL: resolveSellingPrice('WHITE_LABEL', inventoryItem, product),
  };
}

/**
 * Product.pricingStatus: "PRICED" (default, every existing product) or
 * "PENDING" — a finished-goods variant created in Packaging, which records
 * production cost only. A pending product's basePrice column holds 0 purely
 * as storage (the column is required); 0 means "not configured", never free.
 * Saving a real price in Product Master marks it PRICED.
 */
export const PRICING_PENDING = 'PENDING';
export const PRICED = 'PRICED';

/**
 * Billing guard: a Pricing Pending product can only be billed once a real
 * selling price (> 0) resolves for the channel. Never bills it at ₹0.
 * Products that aren't pending are unaffected.
 */
export function assertBillablePrice(product: { name?: string; pricingStatus?: string | null } | null | undefined, rate: number | null | undefined) {
  if (product?.pricingStatus === PRICING_PENDING && !(Number(rate) > 0)) {
    throw new Error(`"${product.name || 'This product'}" is Pricing Pending — set its selling price in Product Master before billing it.`);
  }
}
