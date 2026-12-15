import { resolveSkuPriceMaster } from '../../utils/sku-pricing';
import prisma from '../../lib/prisma';
import { ItemCategory, ProductType } from '@prisma/client';
import { FranchiseService } from '../franchise/franchise.service';
import { PRICED, resolveSellingPrices } from '../../utils/selling-price.util';
import { ProductPricingService } from '../sales/product-pricing.service';
import { mergePricing, readPricing } from '../sales/sku-price-fields';
import { FinishedGoodImportRow, importRowPrices, isSameImportedProduct, skuCandidate } from './finished-goods-import';

// Thrown when a Product.sku collides with an existing row — distinguished
// from other failures so callers (single create + bulk import) can report a
// clean "already exists" instead of letting the raw Prisma P2002 unique-
// constraint error surface as an opaque 500.
export class DuplicateProductError extends Error {
  sku: string;
  constructor(sku: string) {
    super(`A product with SKU "${sku}" already exists`);
    this.name = 'DuplicateProductError';
    this.sku = sku;
  }
}

// Mirrors src/lib/utils/erp.ts's generateSKU() on the frontend (used by the
// standalone Add Product screen) so a SKU for the same
// category/name/size comes out identical no matter which surface created
// it. Keep these two in sync if the prefix map or cleaning rules change.
const SKU_PREFIX_MAP: Record<string, string> = {
  RAW_MATERIAL: 'RM',
  RAW_GRAINS: 'RM-GR',
  RAW_OILS: 'RM-OL',
  RAW_SPICES: 'RM-SP',
  PACKAGING_POUCH: 'PK-PH',
  PACKAGING_LABEL: 'PK-LB',
  PACKAGING_CARTON: 'PK-CT',
  SEMI_FINISHED: 'SF',
  FINISHED_GOOD: 'FG',
  CONSUMABLE: 'CN',
  MAINTENANCE: 'MN',
};

export function generateSku(category: string, name: string, size?: string): string {
  const prefix = SKU_PREFIX_MAP[category] || 'MISC';
  const cleanName = name.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  const cleanSize = size ? size.toUpperCase().replace(/[^A-Z0-9]/g, '') : '';
  return `${prefix}-${cleanName || 'ITEM'}${cleanSize ? '-' + cleanSize : ''}`;
}

// generateSku bakes the pack size (e.g. "500G", "1KG", "250ML") into the last
// SKU segment — there's no dedicated size/unit column on Product, so this is
// the only place that data survives. Every existing FINISHED_GOOD SKU in prod
// matches this shape (verified against all 217 rows), since AddProductClient
// and the bulk-import path both only ever append <number><KG|G|ML|L|PCS|PC>.
const SKU_SIZE_RE = /-(\d+(?:\.\d+)?)(KG|G|ML|L|PCS|PC)$/i;

export function parseSkuPackSize(sku: string | null | undefined): { qty: number; unit: string } | null {
  if (!sku) return null;
  const m = sku.match(SKU_SIZE_RE);
  if (!m) return null;
  return { qty: Number(m[1]), unit: m[2].toUpperCase() };
}

// Keep the Product catalog and the HQ Finished-Goods inventory ledger in sync no matter
// which screen created the record (standalone Product form vs. Inventory Item Master).
// Mirrors the reverse sync in inventory.service.ts (InventoryItem -> Product).
// GST is a single value per Finished Good: Product.taxPercent is authoritative
// and always pushed onto the linked InventoryItem.gstRate here, so the two
// screens that read either field never disagree on the tax rate.
async function syncInventoryItemForProduct(tx: any, product: { id: string; name: string; sku: string | null; basePrice: number; taxPercent: number; productType: ProductType }) {
  if (product.productType !== ProductType.FINISHED_GOOD) return;

  // franchiseId: null is the canonical "HQ-scoped" convention used
  // everywhere else (see InventoryService.createItem, and
  // FinishedGoodsStockClient's isHqFranchise, which treats both a real
  // isHQ-flagged franchise AND a null franchiseId as HQ). This must never
  // be the HQ Franchise row's own id — Franchise.isHQ identifies which
  // franchise IS headquarters; InventoryItem.franchiseId = null is the
  // separate, independent convention for "this stock belongs to HQ".
  // Conflating the two (writing hq.id here) is exactly what caused
  // HQ-owned InventoryItems to end up split between null and the literal
  // HQ id. Always null, regardless of whether an HQ franchise row exists.
  const hqFranchiseId = null;

  // Match by SKU alone when the product has one — falling back to name would
  // wrongly collapse two distinctly-SKU'd weight variants of the same name
  // (e.g. IDLI PODI 150G / 250G) onto a single InventoryItem, since they
  // share a name but must each keep their own stock record. Name-only
  // matching is only correct for the legacy case of a product with no SKU.
  const existing = await tx.inventoryItem.findFirst({
    where: product.sku
      ? { sku: product.sku, franchiseId: hqFranchiseId }
      : { name: { equals: product.name, mode: 'insensitive' }, franchiseId: hqFranchiseId },
  });

  if (existing) {
    await tx.inventoryItem.update({
      where: { id: existing.id },
      data: {
        name: product.name,
        basePrice: product.basePrice || 0,
        // Preserve the explicit Customer / Dealer / Franchise price configuration.
        gstRate: product.taxPercent,
        franchiseId: existing.franchiseId ?? hqFranchiseId,
      },
    });
  } else {
    await tx.inventoryItem.create({
      data: {
        name: product.name,
        sku: product.sku || `FG-${Math.random().toString(36).substring(2, 7).toUpperCase()}`,
        category: ItemCategory.FINISHED_GOOD,
        currentStock: 0,
        unit: 'PC',
        franchiseId: hqFranchiseId,
        basePrice: product.basePrice || 0,
        customerPrice: product.basePrice || 0,
        gstRate: product.taxPercent,
      },
    });
  }
}

export class ProductService {
  /**
   * Fetch all products
   */
  static async getAll(filters: any = {}, franchiseId?: string, includeAll: boolean = false) {
    const products = await prisma.product.findMany({
      where: filters,
      include: { 
        recipe: {
          include: { recipeItems: true }
        }
      },
      orderBy: { name: 'asc' }
    });

    if (franchiseId) {
      const skus = products.map(p => p.sku).filter(Boolean) as string[];
      const namesWithoutSku = products.filter(p => !p.sku).map(p => p.name);
      const inventoryWhere: any[] = [];
      if (skus.length > 0) {
        inventoryWhere.push({ sku: { in: skus } });
      }
      if (namesWithoutSku.length > 0) {
        inventoryWhere.push({ name: { in: namesWithoutSku, mode: 'insensitive' } });
      }

      // A null-franchiseId InventoryItem is the established "HQ-scoped"
      // convention used elsewhere (see InventoryService.createItem and
      // FinishedGoodsStockClient's isHqFranchise) — a strict `franchiseId`
      // equality match here never matches those rows at all, so an HQ item
      // with real stock silently vanished from POS. Only widen the match
      // to include null when this call is actually resolving HQ's own
      // stock (franchiseId IS the real HQ's id, via getHqFranchiseOrNull —
      // the one central resolver every HQ-dependent module must use, never
      // an independent "first active franchise" guess) — a genuine
      // branch's own POS must still see only what's been explicitly
      // dispatched to it, never HQ's central stock for free.
      const hq = await FranchiseService.getHqFranchiseOrNull();
      const resolvingHQStock = !hq || hq.id === franchiseId;
      const scopeFilter = resolvingHQStock
        ? { OR: [{ franchiseId }, { franchiseId: null }] }
        : { franchiseId };

      console.log(`🔍 [ProductAPI] Sourcing stock from Franchise: ${franchiseId}${resolvingHQStock ? ' (+ HQ-scoped/null items)' : ''}`);
      const inventory = await prisma.inventoryItem.findMany({
        where: {
          AND: [
            scopeFilter,
            inventoryWhere.length > 0 ? { OR: inventoryWhere } : {}
          ]
        },
        include: { baseUnit: true, conversions: { include: { unit: true } } }
      });
      console.log(`📦 [ProductAPI] Found ${inventory.length} matching inventory items for stock display`);
      
      const priceMasters = new Map(await Promise.all(products.map(async p => [p.id, p.sku ? await resolveSkuPriceMaster(prisma, p.sku) : null] as const)));
      return products.map(p => {
        const pName = p.name.trim().toLowerCase();
        // Match by SKU strictly when product has a SKU — NEVER fall back to name,
        // which would cause different size/weight variants sharing a name (e.g. APPAM 450G/900G)
        // to collapse onto a single inventory row. Name matching is only valid for legacy SKU-less products.
        const inv = p.sku
          ? inventory.find(i => i.sku && i.sku.trim().toUpperCase() === p.sku!.trim().toUpperCase())
          : inventory.find(i => i.name.trim().toLowerCase() === pName);
        
        const packSize = parseSkuPackSize(p.sku);
        // `unit` must be a real, transactable measurement unit — the one
        // InventoryService.convertUnitToBase actually knows how to resolve
        // against InventoryItem.unit/baseUnit/conversions. packSize (e.g.
        // "450G" parsed off the SKU) describes how much product is in ONE
        // sold unit — a label, not a unit itself — and stays available as
        // its own `packSize` field below for display (see POS/franchise-
        // orders, which already show it that way). Folding
        // `${qty}${unit}` into `unit` here made every sale of a pack-size
        // SKU send a synthetic string like "450G" through the whole sales
        // pipeline, which InventoryService.convertUnitToBase — correctly —
        // can never resolve, since nothing in the unit/conversion system
        // was ever meant to represent "450G" as a real unit. Bare
        // packSize.unit (e.g. "G") IS a real unit code per SKU_SIZE_RE, so
        // it stays as a last-resort fallback when the item truly has no
        // configured unit at all.
        const resolvedUnit = inv?.unit || (inv?.baseUnit as any)?.shortName || (inv?.baseUnit as any)?.code || p.recipe?.yieldUnit || packSize?.unit || 'PC';

        const priceMaster = priceMasters.get(p.id);
        if (!inv) {
          // If resolving for a branch franchise (non-HQ), exclude products
          // that have not yet been transferred/inwarded into this franchise's inventory.
          if (!resolvingHQStock && !includeAll) {
            return null;
          }
          return {
            ...p,
            unit: priceMaster?.unit || resolvedUnit,
            currentStock: 0,
            inventoryFranchiseId: franchiseId || null,
            inventoryBasePrice: p.basePrice,
            inventoryCostPrice: 0,
            costPrice: 0,
            purchasePrice: 0,
            purchaseRate: 0,
            saleRate: p.basePrice,
            gstRate: p.taxPercent,
            baseUnit: null,
            conversions: [],
            packSize,
            // Applicable selling price per channel (null = cannot be billed),
            // from the same resolver POS checkout charges with.
            customerPrice: priceMaster?.customerPrice ?? null, dealerPrice: priceMaster?.dealerPrice ?? null, franchisePrice: priceMaster?.franchisePrice ?? null,
            sellingPrices: resolveSellingPrices(priceMaster, p)
          };
        }

        const prices = priceMaster || inv;
        return {
          ...p,
          unit: resolvedUnit,
          currentStock: inv.currentStock,
          inventoryFranchiseId: inv.franchiseId || (franchiseId || null),
          inventoryBasePrice: inv.basePrice,
          inventoryCostPrice: inv.costPrice,
          costPrice: inv.costPrice ?? 0,
          purchasePrice: inv.costPrice ?? 0,
          purchaseRate: inv.costPrice ?? 0,
          saleRate: p.basePrice,
          gstRate: p.taxPercent,
          // Channel-specific prices live only on InventoryItem, never on
          // Product — without this, POS's getPrice(p, partyType) always
          // fell through to the generic base/franchise price for every
          // channel (the ₹135-shown-for-Dealer bug).
          franchisePrice: prices.franchisePrice,
          dealerPrice: prices.dealerPrice,
          customerPrice: prices.customerPrice,
          baseUnit: inv.baseUnit,
          conversions: inv.conversions,
          packSize,
          sellingPrices: resolveSellingPrices(prices, p),
          // SKU of the Stock Hub (Item Master) record this product resolved
          // to — what Stock Hub displays. Lets POS show the real SKU for a
          // legacy product whose own Product.sku is empty (matched by name).
          // Product.sku itself is left untouched (edit forms save it back).
          inventorySku: inv.sku || null
        };
      }).filter(Boolean) as any[];
    }

    const skus = products.map(p => p.sku).filter(Boolean) as string[];
    const namesWithoutSku = products.filter(p => !p.sku).map(p => p.name);
    const inventoryWhere: any[] = [];
    if (skus.length > 0) {
      inventoryWhere.push({ sku: { in: skus } });
    }
    if (namesWithoutSku.length > 0) {
      inventoryWhere.push({ name: { in: namesWithoutSku, mode: 'insensitive' } });
    }

    const inventory = inventoryWhere.length > 0
      ? await prisma.inventoryItem.findMany({
          where: { OR: inventoryWhere },
          select: { id: true, sku: true, name: true, costPrice: true, basePrice: true, customerPrice: true, unit: true, franchiseId: true }
        })
      : [];

    return products.map(p => {
      const pName = p.name.trim().toLowerCase();
      const inv = p.sku
        ? inventory.find(i => i.sku && i.sku.trim().toUpperCase() === p.sku!.trim().toUpperCase())
        : inventory.find(i => i.name.trim().toLowerCase() === pName);

      const packSize = parseSkuPackSize(p.sku);
      // Same fix as above — packSize describes pack content, not a
      // transactable unit; see the comment on the franchise-scoped branch.
      const resolvedUnit = inv?.unit || p.recipe?.yieldUnit || packSize?.unit || 'PC';
      return {
        ...p,
        unit: resolvedUnit,
        inventoryCostPrice: inv?.costPrice ?? 0,
        costPrice: inv?.costPrice ?? 0,
        purchasePrice: inv?.costPrice ?? 0,
        purchaseRate: inv?.costPrice ?? 0,
        saleRate: p.basePrice,
        gstRate: p.taxPercent,
        packSize,
      };
    });
  }

  /**
   * Create a new product
   */
  static async create(data: any) {
    // Pre-check rather than letting the DB's unique constraint on `sku`
    // surface as a raw Prisma P2002 — callers (single create + bulk import)
    // need a clean, catchable "already exists" instead of an opaque 500.
    if (data.sku) {
      const existing = await prisma.product.findUnique({ where: { sku: data.sku } });
      if (existing) throw new DuplicateProductError(data.sku);
    }

    return prisma.$transaction(tx => ProductService.createInTx(tx, data));
  }

  /**
   * The body of create(), runnable inside a caller's transaction — so another
   * workflow (e.g. Packaging & Confirmation creating a new pack-size variant)
   * gets exactly the same Product + synced HQ InventoryItem, and rolls back
   * together with the rest of its work. Callers do their own duplicate check.
   */
  static async createInTx(tx: any, data: any) {
    const productType: ProductType = data.productType ?? ProductType.FINISHED_GOOD;
    const product = await tx.product.create({
      data: {
        name: data.name,
        sku: data.sku,
        description: data.description,
        basePrice: data.basePrice,
        // Only Packaging creates a Pricing Pending variant; everything else defaults to PRICED.
        ...(data.pricingStatus && { pricingStatus: data.pricingStatus }),
        category: data.category,
        taxPercent: data.taxPercent || 5,
        isActive: true,
        emoji: data.emoji,
        isVeg: data.isVeg ?? true,
        productType,
        shelfLifeDays: data.shelfLifeDays !== undefined && data.shelfLifeDays !== null && data.shelfLifeDays !== ''
          ? Number(data.shelfLifeDays)
          : null,
      },
      include: {
        recipe: true
      }
    });

    await syncInventoryItemForProduct(tx, product);
    return product;
  }

  /**
   * Import Finished Goods from a price list (Excel/CSV). A row that matches an
   * existing product (same name, category and pack size) updates its prices;
   * any other row creates a new Product + synced HQ InventoryItem through
   * create(). No STOCK is ever created here (currentStock stays 0).
   *
   * Prices are saved through Set Price (ProductPricingService.setPrices), so
   * the import follows the same rounding, below-cost guard and price history.
   * A blank price cell leaves the saved price as it is. A per-row failure is
   * collected and reported, never aborts the rest of the batch.
   */
  static async bulkCreateFinishedGoods(
    rows: FinishedGoodImportRow[],
    user: { userId?: string; role?: string; franchiseId?: string | null } | null | undefined,
    options: { channelPricesIncludeGst?: boolean } = {},
  ) {
    type Saved = { id: string; name: string; sku: string | null };
    const created: Saved[] = [];
    const updated: Saved[] = [];
    const duplicates: Array<{ name: string; sku: string; reason: string }> = [];
    const invalid: Array<{ name: string; reason: string }> = [];

    for (const row of rows) {
      const name = String(row.name || '').trim();
      if (!name) {
        invalid.push({ name: '', reason: 'Missing name' });
        continue;
      }

      const sizeUnit = row.size ? `${row.size}${row.unit || ''}` : '';
      const baseSku = generateSku('FINISHED_GOOD', name, sizeUnit);

      try {
        // The SKU only carries 4 letters of the name, so different products can
        // land on the same one. Step to the next free number (FG-KARU2-500G)
        // unless the SKU already holds this very product.
        let sku = baseSku;
        let existing: Awaited<ReturnType<typeof prisma.product.findUnique>> = null;
        for (let n = 1; ; n++) {
          sku = skuCandidate(baseSku, sizeUnit, n);
          existing = await prisma.product.findUnique({ where: { sku } });
          if (!existing || isSameImportedProduct(existing, { name, category: row.category })) break;
        }

        const fileGst = Number(row.gstPercent) > 0 ? Number(row.gstPercent) : undefined;
        const taxPercent = fileGst ?? existing?.taxPercent ?? 5;
        const prices = importRowPrices(row, taxPercent, !!options.channelPricesIncludeGst);
        // Reject a bad price before anything is created for the row.
        mergePricing(readPricing({}), prices, false, taxPercent);

        const product = existing ?? await this.create({
          name,
          sku,
          basePrice: prices.customerPrice ?? 0,
          category: row.category || null,
          taxPercent,
          productType: ProductType.FINISHED_GOOD,
          isVeg: true,
          is_menu_item: true,
        });

        let changed = false;
        const gstChanged = !!existing && fileGst !== undefined && fileGst !== existing.taxPercent;
        if (Object.keys(prices).length || gstChanged) {
          let item = await resolveSkuPriceMaster(prisma, sku);
          if (!item) {
            await this.update(product.id, {}); // recreates the missing HQ stock item
            item = await resolveSkuPriceMaster(prisma, sku);
          }
          if (!item) throw new Error('No HQ stock item found for this product');
          const saved = await ProductPricingService.setPrices(item.id, {
            ...prices,
            ...(gstChanged ? { taxPercent: fileGst } : {}),
            reason: 'Finished goods import',
          }, user);
          changed = saved.changed;
        }

        const summary = { id: product.id, name: product.name, sku: product.sku };
        if (!existing) created.push(summary);
        else if (changed) updated.push(summary);
        else duplicates.push({ name, sku, reason: 'Already up to date' });
      } catch (error: any) {
        invalid.push({ name: sizeUnit ? `${name} ${sizeUnit}` : name, reason: error?.message || 'Unknown error' });
      }
    }

    return { success: created.length, created, updated, duplicates, invalid };
  }

  static async getById(id: string) {
    return prisma.product.findUnique({
      where: { id },
      include: {
        recipe: {
          include: { recipeItems: true }
        }
      }
    });
  }

  static async update(id: string, data: any) {
    const current = await prisma.product.findUniqueOrThrow({ where: { id } });
    const productType: ProductType = data.productType ?? current.productType;
    const basePrice = data.basePrice !== undefined ? Number(data.basePrice) : current.basePrice;

    // Same pre-check as create() — a SKU edit that collides with a
    // DIFFERENT product must surface as a clean, catchable error instead
    // of a raw Prisma P2002 unique-constraint 500.
    if (data.sku !== undefined && data.sku !== current.sku) {
      const existing = await prisma.product.findUnique({ where: { sku: data.sku } });
      if (existing && existing.id !== id) throw new DuplicateProductError(data.sku);
    }

    return prisma.$transaction(async (tx) => {
      const product = await tx.product.update({
        where: { id },
        data: {
          ...(data.name !== undefined && { name: data.name }),
          ...(data.sku !== undefined && { sku: data.sku }),
          ...(data.description !== undefined && { description: data.description }),
          ...(data.basePrice !== undefined && { basePrice: data.basePrice }),
          // Setting a real selling price ends Pricing Pending.
          ...(Number(data.basePrice) > 0 && { pricingStatus: PRICED }),
          ...(data.category !== undefined && { category: data.category }),
          ...(data.taxPercent !== undefined && { taxPercent: data.taxPercent }),
          ...(data.isActive !== undefined && { isActive: data.isActive }),
          ...(data.emoji !== undefined && { emoji: data.emoji }),
          ...(data.isVeg !== undefined && { isVeg: data.isVeg }),
          ...(data.productType !== undefined && { productType: data.productType }),
          ...(data.shelfLifeDays !== undefined && {
            shelfLifeDays: data.shelfLifeDays === null || data.shelfLifeDays === ''
              ? null
              : Number(data.shelfLifeDays),
          }),
        },
        include: { recipe: true }
      });

      await syncInventoryItemForProduct(tx, product);
      return product;
    });
  }

  static async delete(id: string) {
    return prisma.product.delete({ where: { id } });
  }

  static async linkExistingProduct(data: { inventoryItemId: string; productId: string }) {
    return prisma.$transaction(async (tx) => {
      const item = await tx.inventoryItem.findUnique({ where: { id: data.inventoryItemId } });
      if (!item) throw new Error('Inventory item not found');

      const product = await tx.product.findUnique({ where: { id: data.productId } });
      if (!product) throw new Error('Product not found');

      if (product.sku && item.sku && product.sku.toUpperCase() !== item.sku.toUpperCase()) {
        throw new Error(`Cannot link these products because their SKUs are different.\nInventory SKU: ${item.sku}\nProduct SKU: ${product.sku}.\nCreate a Product using the existing inventory SKU (${item.sku}) instead, or select a Product with the same SKU.`);
      }

      await tx.inventoryItem.update({
        where: { id: item.id },
        data: {
          name: product.name,
          basePrice: product.basePrice || item.basePrice || 0,
          gstRate: product.taxPercent,
        },
      });

      if (item.sku.toUpperCase().startsWith('RCP-')) {
        const recipeCode = item.sku.split('-').slice(0, 2).join('-');
        const recipe = await tx.recipe.findFirst({
          where: { OR: [{ recipeCode }, { name: { equals: item.name, mode: 'insensitive' } }] },
        });
        if (recipe) {
          await tx.recipe.update({
            where: { id: recipe.id },
            data: { productId: product.id },
          });
        }
      }

      return { success: true, item, product };
    });
  }

  static async getBulkProducts() {
    const products = await prisma.product.findMany({
      where: { isActive: true },
      select: { id: true, name: true, sku: true, category: true, basePrice: true, taxPercent: true }
    });

    const families = new Map<string, {
      canonicalProduct: any;
      baseName: string;
      category: string;
      variants: any[];
    }>();

    for (const p of products) {
      const raw = p.name;
      const baseName = raw.replace(/\s*\(?\s*\d+(\.\d+)?\s*(kg|g|l|ml|pcs|pc)\.?\s*\)?\s*$/i, '').trim() || raw;
      const key = baseName.toUpperCase();
      if (!families.has(key)) {
        families.set(key, {
          canonicalProduct: p,
          baseName,
          category: p.category || 'FINISHED_GOOD',
          variants: []
        });
      }
      families.get(key)!.variants.push(p);
    }

    const hq = await FranchiseService.getHqFranchiseOrNull();
    const franchiseId = hq?.id || null;

    const result: any[] = [];
    for (const [, family] of families.entries()) {
      const p = family.canonicalProduct;
      const baseCode = (p.sku || p.name)
        .replace(/-(\d+(?:\.\d+)?)(KG|G|ML|L|PCS|PC)$/i, '')
        .replace(/[^A-Za-z0-9]/g, '')
        .slice(0, 8)
        .toUpperCase() || 'PROD';
      const bulkSku = `${baseCode}-BULK`;
      const bulkName = `${family.baseName} - Bulk`;

      let bulkItem = await prisma.inventoryItem.findFirst({
        where: {
          OR: [
            { sku: bulkSku },
            { name: bulkName }
          ]
        }
      });

      if (!bulkItem) {
        bulkItem = await prisma.inventoryItem.create({
          data: {
            name: bulkName,
            sku: bulkSku,
            category: 'SEMI_FINISHED',
            currentStock: 0,
            unit: 'KG',
            minimumStock: 5,
            franchiseId,
            gstRate: p.taxPercent || 5,
          }
        });
      }

      result.push({
        id: family.canonicalProduct.id,
        productId: family.canonicalProduct.id,
        name: family.baseName,
        category: family.category,
        inventoryItemId: bulkItem.id,
        sku: bulkItem.sku,
        unit: bulkItem.unit,
        currentStock: bulkItem.currentStock,
        price: bulkItem.costPrice || 0,
        gstRate: bulkItem.gstRate || p.taxPercent || 5,
        compatibleUnits: ['KG', 'G', 'L', 'ML', 'PCS'],
        variants: family.variants
      });
    }

    return result.sort((a, b) => a.name.localeCompare(b.name));
  }
}
