import {FinishedGoodsLowStockService,finishedGoodsStockStatus} from '../settings/finished-goods-low-stock';
import { FranchiseService } from '../franchise/franchise.service';
import { AlertService } from '../alerts/alert.service';
import prisma from
  '../../lib/prisma';
import { ItemCategory, StockMovementType, Prisma } from '@prisma/client';
import { areUnitsEquivalent, normalizeUnit, convertUnit, areUnitsConvertible } from '../../lib/conversion';
import { expiryCutoff, isLotExpired } from './lot-eligibility';
import { PurchaseLotsService } from './purchase-lots.service';
import { branchIdOf } from '../procurement/purchase-scope';
import { writeAuditLog, AuditActor } from '../../lib/audit-log';
import { AppError } from '../../middleware/error.middleware';

export interface FifoConsumption {
  batchId: string;
  // The purchase bill this batch was received under (see grn.service.ts) —
  // what the business actually identifies a lot by, not an internal id.
  billNumber: string;
  productBatchId: string | null;
  qty: number;
  unitCost: number;
  totalCost: number;
}

export interface FifoConsumptionResult {
  consumptions: FifoConsumption[];
  consumedFromBatches: number;
  totalCost: number;
  unitCost: number;
  // Quantity of this item sitting in BLOCKED/RETURNED (recalled/quarantined)
  // lots that depleteBatchesFIFO deliberately skipped. A shortfall alongside
  // a nonzero value here means the "missing" stock isn't untracked/legacy —
  // it's specifically quarantined material, and recordMovement uses this to
  // refuse the transaction instead of silently falling back to the item's
  // aggregate currentStock (see recordMovement's blockRecalled check).
  blockedQtyAvailable: number;
}

function mapCategoryToDb(category?: string): ItemCategory {
  if (!category) return ItemCategory.RAW_MATERIAL;
  if (category.startsWith('RAW_')) return ItemCategory.RAW_MATERIAL;
  if (category.startsWith('PACKAGING_')) return ItemCategory.PACKAGING;
  if (category === 'SEMI_FINISHED') return ItemCategory.SEMI_FINISHED;
  if (category === 'FINISHED_GOOD') return ItemCategory.FINISHED_GOOD;
  if (category === 'PACKAGING') return ItemCategory.PACKAGING;
  return ItemCategory.RAW_MATERIAL;
}

// Keeps the Product catalog in sync with an HQ FINISHED_GOOD/SEMI_FINISHED
// InventoryItem — shared by createItem and updateItem so there's exactly
// one matching rule instead of two copies that can drift.
//
// Matches by SKU first: once a product has a SKU, it's the reliable unique
// key (mirrors matchesProduct() on the frontend). The name-only fallback
// is scoped to `sku: null` — a legacy product that never got a real SKU —
// so it can never grab a DIFFERENT, already-SKU'd product just because it
// happens to share a display name (e.g. the 500G/250G weight variants of
// the same product name, which the bulk-import flow explicitly creates as
// two distinct SKUs). Without that scope, a name match could try to
// overwrite an unrelated product's SKU and hit its unique constraint.
async function syncProductFromInventoryItem(tx: any, item: { name: string; sku: string; basePrice?: number | null; category: ItemCategory; hsnCode?: string | null; sacCode?: string | null; gstRate?: number | null; discountType?: string | null; discountValue?: number | null }) {
  const existingProduct = await tx.product.findFirst({ where: { sku: item.sku } })
    ?? await tx.product.findFirst({ where: { name: { equals: item.name, mode: 'insensitive' }, sku: null } });

  const taxPercent = item.gstRate !== undefined && item.gstRate !== null ? item.gstRate : 5;

  if (!existingProduct) {
    await tx.product.create({
      data: {
        name: item.name,
        sku: item.sku,
        basePrice: item.basePrice || 0,
        taxPercent,
        hsnCode: item.hsnCode || null,
        sacCode: item.sacCode || null,
        discountType: item.discountType || "PERCENT",
        discountValue: item.discountValue || 0,
        isActive: true,
        productType: item.category === ItemCategory.FINISHED_GOOD ? 'FINISHED_GOOD' : 'MADE_TO_ORDER',
        category: 'Automated Sync'
      }
    });
    console.log(`✅ [Sync] Created new product for HQ Inventory Item: ${item.name}`);
  } else {
    await tx.product.update({
      where: { id: existingProduct.id },
      data: {
        name: item.name,
        sku: item.sku,
        basePrice: item.basePrice || 0,
        taxPercent: item.gstRate !== undefined && item.gstRate !== null ? item.gstRate : existingProduct.taxPercent,
        hsnCode: item.hsnCode !== undefined ? item.hsnCode : existingProduct.hsnCode,
        sacCode: item.sacCode !== undefined ? item.sacCode : existingProduct.sacCode,
        discountType: item.discountType !== undefined ? item.discountType : existingProduct.discountType,
        discountValue: item.discountValue !== undefined ? item.discountValue : existingProduct.discountValue
      }
    });
    console.log(`🔄 [Sync] Updated existing product for HQ Inventory Item: ${item.name}`);
  }
}

export class InventoryService {
  // Compute current stock from movement ledger — single source of truth
  static async computeStock(itemId: string, tx: any = prisma): Promise<number> {
    const movements = await tx.stockMovement.findMany({
      where: { itemId },
      select: { quantity: true, baseQty: true }
    });
    return movements.reduce((acc: number, m: any) => acc + (m.baseQty !== null ? m.baseQty : m.quantity), 0);
  }

  /**
   * Per-warehouse balance for one item. `Warehouse`/`WarehouseBin` previously
   * existed only as tags on StockMovement with no real per-warehouse balance
   * anywhere. Movements that don't carry a warehouseId (POS/Production
   * currently don't tag one) are attributed to the item's franchise's
   * `primaryWarehouseId` for this aggregate, rather than retrofitting every
   * movement-creation call site to always pass a warehouse.
   */
  static async computeWarehouseStock(itemId: string, warehouseId: string, tx: any = prisma): Promise<number> {
    const item = await tx.inventoryItem.findUnique({
      where: { id: itemId },
      include: { franchise: { select: { primaryWarehouseId: true } } }
    });
    const primaryWarehouseId = item?.franchise?.primaryWarehouseId;

    const movements = await tx.stockMovement.findMany({
      where: { itemId },
      select: { quantity: true, baseQty: true, warehouseId: true }
    });

    return movements.reduce((acc: number, m: any) => {
      const effectiveWarehouseId = m.warehouseId || primaryWarehouseId;
      if (effectiveWarehouseId !== warehouseId) return acc;
      return acc + (m.baseQty !== null ? m.baseQty : m.quantity);
    }, 0);
  }

  /**
   * Balances for every item that has ever moved through this warehouse
   * (directly or via the franchise's primary-warehouse default).
   */
  static async getWarehouseStockReport(warehouseId: string) {
    const warehouse = await prisma.warehouse.findUnique({ where: { id: warehouseId } });
    if (!warehouse) throw new Error('Warehouse not found');

    const franchisesUsingAsPrimary = await prisma.franchise.findMany({
      where: { primaryWarehouseId: warehouseId },
      select: { id: true }
    });
    const primaryFranchiseIds = franchisesUsingAsPrimary.map((f) => f.id);

    // Candidate items: anything tagged directly on a movement to this
    // warehouse, plus everything belonging to a franchise whose primary
    // warehouse is this one (movements there might not tag a warehouse at all).
    const [directItemIds, franchiseItems] = await Promise.all([
      prisma.stockMovement.findMany({
        where: { warehouseId },
        select: { itemId: true },
        distinct: ['itemId']
      }),
      primaryFranchiseIds.length > 0
        ? prisma.inventoryItem.findMany({
            where: { franchiseId: { in: primaryFranchiseIds } },
            select: { id: true, name: true, sku: true, unit: true }
          })
        : Promise.resolve([])
    ]);

    const itemIds = new Set<string>(directItemIds.map((m) => m.itemId));
    franchiseItems.forEach((i) => itemIds.add(i.id));

    const items = await prisma.inventoryItem.findMany({
      where: { id: { in: Array.from(itemIds) } },
      select: { id: true, name: true, sku: true, unit: true }
    });

    const balances = await Promise.all(
      items.map(async (item) => ({
        itemId: item.id,
        name: item.name,
        sku: item.sku,
        unit: item.unit,
        balance: await this.computeWarehouseStock(item.id, warehouseId)
      }))
    );

    return {
      warehouse: { id: warehouse.id, name: warehouse.name },
      balances: balances.filter((b) => Math.abs(b.balance) > 0.001)
    };
  }

  // franchiseId is optional: Prisma drops an `undefined` where-key entirely,
  // so omitting it here correctly means "every franchise" (SUPER_ADMIN's
  // global view), not "no results" — do not substitute a default franchise.
  static async getInventory(franchiseId: string | undefined, includeInactive = false, excludeCategories?: ItemCategory[], category?: ItemCategory, asOfDate?: string) {
    let scopeFilter: any = {};
    if (franchiseId) {
      const hq = await FranchiseService.getHqFranchiseOrNull();
      const isHQ = !hq || hq.id === franchiseId;
      scopeFilter = isHQ ? { OR: [{ franchiseId }, { franchiseId: null }] } : { franchiseId };
    }

    const items = await prisma.inventoryItem.findMany({
      where: {
        ...scopeFilter,
        ...(includeInactive ? {} : { isActive: true }),
        ...(excludeCategories && excludeCategories.length > 0 ? { category: { notIn: excludeCategories } } : {}),
        ...(category ? { category } : {})
      },
      include: {
        movements: { orderBy: { createdAt: 'desc' }, take: 5 },
        vendor: true,
        inventoryBatches: {
          where: { currentQty: { gt: 0 } },
          select: { currentQty: true, status: true, expDate: true }
        }
      },
      orderBy: { name: 'asc' },
    });

    const asOfBoundary = asOfDate
      ? (/^\d{4}-\d{2}-\d{2}$/.test(asOfDate)
          ? new Date(`${asOfDate}T23:59:59.999+05:30`)
          : (() => {
              const d = new Date(asOfDate);
              d.setHours(23, 59, 59, 999);
              return d;
            })())
      : undefined;

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const itemWhere = franchiseId ? { item: scopeFilter } : {};

    const movementsToday = await prisma.stockMovement.findMany({
      where: { ...itemWhere, createdAt: { gte: today } },
    });

    // Recompute stock from movements for accuracy (scoped to asOfBoundary when provided)
    const allMovements = await prisma.stockMovement.findMany({
      where: {
        ...itemWhere,
        ...(asOfBoundary ? { createdAt: { lte: asOfBoundary } } : {})
      },
      select: { itemId: true, quantity: true, baseQty: true },
    });
    const stockMap = new Map<string, number>();
    allMovements.forEach(m => {
      const val = m.baseQty !== null ? m.baseQty : m.quantity;
      stockMap.set(m.itemId, (stockMap.get(m.itemId) || 0) + val);
    });

    // Identify which items have EVER been purchased (from movements or linked vendor)
    const itemsWithPurchaseMovements = await prisma.stockMovement.findMany({
      where: {
        ...itemWhere,
        movementType: StockMovementType.PURCHASE_IN
      },
      select: { itemId: true },
      distinct: ['itemId']
    });
    const purchasedItemIds = new Set(itemsWithPurchaseMovements.map(m => m.itemId));

    // Calculate "Incoming" stock from Pending/Approved but not yet Received POs
    const pendingOrders = await prisma.procurementOrderItem.findMany({
      where: {
        procurementOrder: { status: { in: ['PENDING_APPROVAL', 'APPROVED', 'SENT', 'PARTIALLY_RECEIVED'] } },
        ...(franchiseId ? { inventoryItem: scopeFilter } : {})
      },
      select: { inventoryItemId: true, quantity: true }
    });
    const pendingMap = new Map();
    pendingOrders.forEach(po => {
      pendingMap.set(po.inventoryItemId, (pendingMap.get(po.inventoryItemId) || 0) + po.quantity);
    });

    const itemSkus = Array.from(new Set(items.map(i => i.sku).filter(Boolean)));
    const matchingProducts = itemSkus.length > 0
      ? await prisma.product.findMany({
          where: { sku: { in: itemSkus } },
          select: { sku: true, category: true }
        })
      : [];
    const productCategoryBySku = new Map<string, string>();
    for (const p of matchingProducts) {
      if (p.sku && p.category) {
        productCategoryBySku.set(p.sku, p.category);
      }
    }

    const finishedThreshold = items.some(item=>item.category==='FINISHED_GOOD') ? await FinishedGoodsLowStockService.threshold() : 5;
    return items.map(item => {
      // Use recomputed stock from ledger (movements) as source of truth
      // When asOfDate is provided, any item with no movements prior to boundary has 0 stock
      const hasMovements = stockMap.has(item.id);
      const computedStock = hasMovements
        ? (stockMap.get(item.id) ?? 0)
        : asOfBoundary
        ? 0
        : item.currentStock;

      const todayMoves = movementsToday.filter(m => m.itemId === item.id);
      const inbound = todayMoves.filter(m => (m.baseQty !== null ? m.baseQty : m.quantity) > 0).reduce((s, m) => s + (m.baseQty !== null ? m.baseQty : m.quantity), 0);
      const outbound = Math.abs(todayMoves.filter(m => (m.baseQty !== null ? m.baseQty : m.quantity) < 0).reduce((s, m) => s + (m.baseQty !== null ? m.baseQty : m.quantity), 0));

      const minStock = item.category==='FINISHED_GOOD' ? finishedThreshold : Number(item.minimumStock || 0);
      const shortfall = Math.max(0, minStock - computedStock);
      const productCategory = productCategoryBySku.get(item.sku) || null;
      const effectiveCategory = productCategory || item.category;
      const stockStatus = item.category==='FINISHED_GOOD' ? finishedGoodsStockStatus(computedStock,finishedThreshold) : undefined;
      const status = stockStatus ? (stockStatus==='IN_STOCK'?'SAFE':'LOW') : minStock > 0 && computedStock < minStock ? 'LOW' : 'SAFE';

      const incomingStock = pendingMap.get(item.id) || 0;

      // An item is considered "Purchased" if it has a linked vendor OR has been purchased in the past OR has a pending order
      const hasPurchaseMovement = item.movements?.some(m => m.movementType === 'PURCHASE_IN');
      const isPurchased = !!item.vendorId || purchasedItemIds.has(item.id) || hasPurchaseMovement || incomingStock > 0;

      let transferableStock = computedStock;
      // Note: TypeScript might complain if batches isn't explicitly defined on the type, but it is since we included it.
      const batches = (item as any).inventoryBatches || [];
      if (batches.length > 0) {
        let eligibleBatchesQty = 0;
        let blockedQtyAvailable = 0;
        for (const b of batches) {
          if (b.status === 'BLOCKED' || b.status === 'RETURNED') {
            blockedQtyAvailable += Number(b.currentQty);
          } else if (b.status === 'APPROVED' && (!b.expDate || new Date(b.expDate) >= today)) {
            eligibleBatchesQty += Number(b.currentQty);
          }
        }

        if (blockedQtyAvailable > 0) {
          transferableStock = Math.min(eligibleBatchesQty, computedStock);
        } else {
          const totalTrackedQty = batches.reduce((acc: number, b: any) => acc + Number(b.currentQty), 0);
          const untrackedQty = Math.max(0, computedStock - totalTrackedQty);
          transferableStock = Math.min(eligibleBatchesQty + untrackedQty, computedStock);
        }
      }
      transferableStock = Math.max(0, transferableStock);

      return {
        ...item,
        currentStock: computedStock,
        minimumStock: Number(item.minimumStock || 0),
        lowStockThreshold: minStock,
        stockStatus,
        minStock,
        shortfall,
        productCategory,
        effectiveCategory,
        transferableStock,
        inbound,
        outbound,
        status,
        isPurchased,
        incomingStock
      };
    });
  }

  static async getItemById(id: string) {
    const item = await prisma.inventoryItem.findUnique({
      where: { id },
      include: {
        movements: { orderBy: { createdAt: 'desc' }, take: 50 },
        vendor: true,
      },
    });
    if (!item) return null;

    const computedStock = await this.computeStock(id);
    return { ...item, currentStock: computedStock };
  }

  static async createItem(data: any) {
    // HQ's own items are stored with franchiseId null, whichever id the caller
    // sent, so the name check must look there. Finished goods are left out at
    // HQ: their pack sizes share one name and are told apart by SKU.
    const branchId = await branchIdOf(data.franchiseId);
    const namesAreUnique = branchId || ['RAW_MATERIAL', 'PACKAGING'].includes(mapCategoryToDb(data.category));
    if (data.name && namesAreUnique) {
      const existing = await prisma.inventoryItem.findFirst({
        where: {
          franchiseId: branchId,
          name: { equals: data.name, mode: 'insensitive' },
          vendorId: data.vendorId // Only block if the same name AND same vendor (or both manual)
        }
      });
      if (existing) {
        const sourceLabel = data.vendorId ? "the same vendor" : "manual entry";
        throw new Error(`A material with the name "${data.name}" already exists for ${sourceLabel}. Please update the existing record or use a distinct name.`);
      }
    }

    const targetFranchiseId = (data.franchiseId && typeof data.franchiseId === 'string' && data.franchiseId.trim().length > 0)
      ? data.franchiseId.trim()
      : null;

    const sku = (data.sku && typeof data.sku === 'string' && data.sku.trim().length > 0)
      ? data.sku.trim().toUpperCase()
      : `RM-${Math.random().toString(36).substring(2, 7).toUpperCase()}`;

    // Validate SKU uniqueness for this target scope before creation
    const existingSkuItem = await prisma.inventoryItem.findFirst({
      where: {
        sku: { equals: sku, mode: 'insensitive' },
        franchiseId: targetFranchiseId,
      }
    });
    if (existingSkuItem) {
      throw new Error(`An item with SKU "${sku}" already exists in the catalog.`);
    }

    return prisma.$transaction(async tx => {

      // No franchiseId given at all — historically treated as an HQ-scoped
      // item (falls through to the isHQ pricing branch below).
      let isHQ = true;

      if (targetFranchiseId) {
        let franchise = await tx.franchise.findUnique({ where: { id: targetFranchiseId } });
        if (!franchise) {
          console.log(`⚠️ Franchise '${targetFranchiseId}' not found in DB. Auto-creating default franchise record...`);
          // Never auto-created as HQ (schema default isHQ=false) — HQ status
          // is only ever granted by explicitly setting Franchise.isHQ, never
          // inferred here just because the caller happened to pass 'hq-001'.
          franchise = await tx.franchise.create({
            data: {
              id: targetFranchiseId,
              name: targetFranchiseId === 'hq-001' ? 'Main Headquarters' : `Franchise ${targetFranchiseId}`,
              location: 'Default Location',
              ownerName: 'Super Admin',
              contactNum: '0000000000',
              status: 'ACTIVE'
            }
          });
        }
        // Franchise.isHQ identifies WHICH franchise is headquarters;
        // InventoryItem.franchiseId = null is the separate convention for
        // "this stock belongs to HQ" — storing the HQ franchise's own id
        // here instead of null is what split HQ inventory between null and
        // a literal id (see syncInventoryItemForProduct's identical fix).
        data.franchiseId = franchise.isHQ ? null : franchise.id;
        isHQ = franchise.isHQ;
      } else {
        data.franchiseId = null;
      }

      const createData: any = {
        name: data.name,
        sku,
        category: mapCategoryToDb(data.category),
        currentStock: 0,
        unit: data.unit || (data.category === 'FINISHED_GOOD' ? 'PC' : 'kg'),
        minimumStock: data.minimumStock || 10,
        hsnCode: data.hsnCode,
        gstRate: data.gstRate !== undefined ? Number(data.gstRate) : 5,
        franchiseId: data.franchiseId,
        vendorId: data.vendorId,
      };

      // Financial fields (Safe injection)
      if (data.costPrice !== undefined) createData.costPrice = Number(data.costPrice) || 0;
      if (data.franchisePrice !== undefined) createData.franchisePrice = Number(data.franchisePrice) || 0;
      if (data.dealerPrice !== undefined) createData.dealerPrice = Number(data.dealerPrice) || 0;
      if (data.customerPrice !== undefined) createData.customerPrice = Number(data.customerPrice) || 0;
      if (data.discountType !== undefined) createData.discountType = data.discountType;
      if (data.discountValue !== undefined) createData.discountValue = Number(data.discountValue) || 0;

      // Inherit an existing Product's price when the caller didn't supply
      // one — without this, creating the (missing) InventoryItem for an
      // already-priced Finished Good product (e.g. the Stock Hub "Edit"
      // auto-create-on-first-click flow) defaults to ₹0 here, and then this
      // same function's own Product-sync below pushes that ₹0 back onto
      // the product, silently erasing a real price the moment someone
      // first opens the Item Master for it.
      let inheritedBasePrice: number | undefined;
      if (data.basePrice === undefined && data.franchisePrice === undefined) {
        const matchingProduct = await tx.product.findFirst({ where: { sku } });
        if (matchingProduct && matchingProduct.basePrice) inheritedBasePrice = matchingProduct.basePrice;
      }

      if (isHQ) {
        createData.basePrice = Number(data.franchisePrice) || Number(data.basePrice) || inheritedBasePrice || 0;
      } else {
        if (data.basePrice !== undefined || inheritedBasePrice !== undefined) {
          createData.basePrice = Number(data.basePrice) || inheritedBasePrice || 0;
        }
      }
      if (inheritedBasePrice !== undefined && data.customerPrice === undefined) createData.customerPrice = inheritedBasePrice;

      const item = await tx.inventoryItem.create({
        data: createData,
      });

      if (data.initialStock > 0) {
        await this.recordMovement(tx, {
          itemId: item.id,
          type: StockMovementType.ADJUSTMENT,
          quantity: data.initialStock,
          referenceType: 'ADJUSTMENT',
          note: 'Opening Stock Balance',
          userId: data.userId,
          warehouseId: (data.warehouseId || '').trim() || null,
        });
      }

      // ─── AUTOMATION: Sync with Product Master if category is FINISHED_GOOD or SEMI_FINISHED at HQ ───
      const orderableCategories: ItemCategory[] = [ItemCategory.FINISHED_GOOD, ItemCategory.SEMI_FINISHED];
      
      if (orderableCategories.includes(item.category)) {
        if (isHQ) {
          // This whole sync is best-effort background consistency, not
          // something the user's actual Save action should ever hard-fail
          // on — a sync collision used to bubble up as a raw 500 (P2002)
          // and abort the entire create, even though the InventoryItem
          // itself (and its stock movement) had already succeeded.
          try {
            await syncProductFromInventoryItem(tx, item);
          } catch (syncErr: any) {
            console.warn(`[Sync] Skipped Product sync for "${item.name}" (${item.sku}):`, syncErr.message);
          }
        }
      }

      return item;
    });
  }

  // Only update metadata — never update currentStock directly
  static async updateItem(id: string, data: any) {
    const currentItem = await prisma.inventoryItem.findUnique({ where: { id } });
    const finalCategory = data.category ? mapCategoryToDb(data.category) : currentItem?.category;
    
    const { currentStock: _currentStock, ...safeData } = data; // strip any stock field
    if (safeData.category) {
      safeData.category = mapCategoryToDb(safeData.category);
    }

    const franchiseId = safeData.franchiseId || (await prisma.inventoryItem.findUnique({ where: { id }, select: { franchiseId: true } }))?.franchiseId;
    // No franchiseId at all -> HQ-scoped, same convention createItem uses
    // (see its comment). This used to default to `isHQ = false` instead,
    // so an HQ item created with no franchiseId (the normal case — see
    // createItem) never had its Product-sync run on subsequent edits, only
    // on its initial create.
    let isHQ = true;
    if (franchiseId) {
      const franchise = await prisma.franchise.findUnique({ where: { id: franchiseId } });
      isHQ = franchise?.isHQ || false;
    }

    if (isHQ && (data.franchisePrice !== undefined || data.basePrice !== undefined)) {
      safeData.basePrice = data.franchisePrice !== undefined ? (Number(data.franchisePrice) || 0) : (Number(data.basePrice) || 0);
    }

    // Filter to only include fields defined in Prisma schema to avoid unknown argument errors
    const validFields = [
      'name', 'sku', 'category', 'unit', 'minimumStock', 'batchNo', 
      'expiryDate', 'franchiseId', 'vendorId', 'gstRate', 'hsnCode', 
      'isActive', 'basePrice', 'costPrice', 'franchisePrice', 'dealerPrice', 'customerPrice',
      'discountType', 'discountValue'
    ];

    const updatePayload: any = {};
    for (const key of validFields) {
      if (safeData[key] !== undefined) {
        if (key === 'gstRate' || key === 'minimumStock' || key === 'discountValue') {
          updatePayload[key] = Number(safeData[key]) || 0;
        } else if (key === 'basePrice' || key === 'costPrice' || key === 'franchisePrice' || key === 'dealerPrice' || key === 'customerPrice') {
          updatePayload[key] = safeData[key] === null ? null : (Number(safeData[key]) || 0);
        } else {
          updatePayload[key] = safeData[key];
        }
      }
    }

    const updated = await prisma.inventoryItem.update({ where: { id }, data: updatePayload });

    // Master-data updates must NEVER mutate stock, change currentStock, or create StockMovements.
    // Stock adjustments are handled strictly via explicit inventory transaction endpoints.

    // Sync on update as well if category is orderable — same best-effort
    // resilience as createItem: this must never fail the user's actual
    // Save (see syncProductFromInventoryItem for the matching rule).
    const orderableCategories: ItemCategory[] = [ItemCategory.FINISHED_GOOD, ItemCategory.SEMI_FINISHED];
    if (orderableCategories.includes(updated.category)) {
      if (isHQ) {
        try {
          await syncProductFromInventoryItem(prisma, updated);
        } catch (syncErr: any) {
          console.warn(`[Sync] Skipped Product sync for "${updated.name}" (${updated.sku}):`, syncErr.message);
        }
      }
    }
    return updated;
  }

  static async deleteItem(id: string) {
    // Check for critical dependencies to provide helpful error messages
    const [
      recipeLinks,
      productionLinks,
      poLinks,
      movementLinks,
      requestLinks,
      transferLinks
    ] = await Promise.all([
      prisma.recipeItem.count({ where: { inventoryItemId: id } }),
      prisma.productionItem.count({ where: { inventoryItemId: id } }),
      prisma.procurementOrderItem.count({ where: { inventoryItemId: id } }),
      prisma.stockMovement.count({ where: { itemId: id } }),
      prisma.stockRequestItem.count({ where: { inventoryItemId: id } }),
      prisma.stockTransferItem.count({ where: { inventoryItemId: id } })
    ]);

    if (recipeLinks > 0) {
      throw new Error(`Deletion Blocked: This material is part of ${recipeLinks} recipe(s). Please remove it from your recipes first.`);
    }

    if (productionLinks > 0 || movementLinks > 0) {
      const totalHistory = productionLinks + movementLinks;
      throw new Error(`Deletion Blocked: This item has ${totalHistory} recorded history entries (Production/Stock Movements). Deleting it would break audit logs. Please mark it as 'Inactive' instead.`);
    }

    if (poLinks > 0) {
      throw new Error(`Deletion Blocked: This material is referenced in ${poLinks} purchase order(s) or GRNs.`);
    }

    if (requestLinks > 0 || transferLinks > 0) {
      throw new Error(`Deletion Blocked: This material is linked to pending branch requests or transfers.`);
    }

    return prisma.$transaction(async tx => {
      const item = await tx.inventoryItem.findUnique({ where: { id } });

      if (item && (item.category === 'FINISHED_GOOD' || item.category === 'SEMI_FINISHED')) {
        const franchise = item.franchiseId ? await tx.franchise.findUnique({ where: { id: item.franchiseId } }) : null;
        const isHQ = franchise?.isHQ || false;

        if (isHQ) {
          const syncedProduct = await tx.product.findUnique({ where: { sku: item.sku || "" } });
          if (syncedProduct) {
            // Only delete product if it has no sales history
            const usageCount = await tx.orderItem.count({ where: { productId: syncedProduct.id } });
            if (usageCount === 0) {
              await tx.product.delete({ where: { id: syncedProduct.id } });
              console.log(`🗑️ [Sync] Deleted synced product master: ${item.name}`);
            }
          }
        }
      }

      return tx.inventoryItem.delete({ where: { id } });
    });
  }

  static async deactivateItem(id: string) {
    return (prisma.inventoryItem as any).update({
      where: { id },
      data: { isActive: false },
    });
  }

  static async activateItem(id: string) {
    return (prisma.inventoryItem as any).update({
      where: { id },
      data: { isActive: true },
    });
  }

  // Internal: stock-in via GRN / procurement — not exposed as free-form UI edit
  static async stockIn(data: { itemId: string; quantity: number; unit?: string; type?: any; note?: string; userId?: string; referenceType?: string; referenceId?: string }, externalTx?: any) {
    const run = (tx: any) =>
      this.recordMovement(tx, {
        itemId: data.itemId,
        type: data.type ?? 'PURCHASE_IN',
        quantity: data.quantity,
        transactionUnit: data.unit,
        note: data.note,
        userId: data.userId,
        referenceType: data.referenceType,
        referenceId: data.referenceId,
      });
    return externalTx ? run(externalTx) : prisma.$transaction(run);
  }

  // Internal: stock-out via production / waste — not exposed as free-form UI edit
  static async stockOut(data: { itemId: string; quantity: number; unit?: string; type?: any; note?: string; userId?: string; referenceType?: string; referenceId?: string; strictFIFO?: boolean }, externalTx?: any) {
    const run = (tx: any) =>
      this.recordMovement(tx, {
        itemId: data.itemId,
        type: data.type ?? 'PRODUCTION_OUT',
        quantity: -data.quantity,
        transactionUnit: data.unit,
        note: data.note,
        userId: data.userId,
        referenceType: data.referenceType,
        referenceId: data.referenceId,
        strictFIFO: data.strictFIFO,
      });
    return externalTx ? run(externalTx) : prisma.$transaction(run);
  }

  // Physical count adjustment. Callers (controller) enforce item ownership;
  // this validates the count, serializes concurrent adjustments of the same
  // item with a row lock, and writes an audit record in the same transaction.
  static async adjustStock(
    data: { itemId: string; newQuantity: number; unit?: string; note?: string; userId?: string; actor?: AuditActor; decreaseOnly?: boolean },
    externalTx?: any
  ) {
    if (typeof data.newQuantity !== 'number' || !Number.isFinite(data.newQuantity) || data.newQuantity < 0) {
      throw new AppError('newQuantity must be a finite number of zero or more.', 400);
    }
    const run = async (tx: any) => {
      // Two concurrent adjustments would otherwise both read the same stock
      // and both apply their full difference.
      await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE id = ${data.itemId} FOR UPDATE`;
      const computedStock = await this.computeStock(data.itemId, tx);
      const difference = data.newQuantity - computedStock;
      if (difference === 0) return { message: 'No change needed' };
      if (data.decreaseOnly && difference > 0) {
        throw new AppError('A branch cannot add stock by adjustment. Stock comes in by a goods receipt or from HQ (send a product request); ask the Super Admin to correct a wrong count.', 403);
      }

      await writeAuditLog(tx, {
        module: 'INVENTORY',
        action: 'STOCK_ADJUSTMENT',
        recordId: data.itemId,
        oldValue: { stock: computedStock },
        newValue: { stock: data.newQuantity, difference, note: data.note || null },
        actor: data.actor || { userId: data.userId }
      });

      // A positive adjustment (physical count found MORE stock, or an
      // opening balance) must land in an APPROVED InventoryBatch, not just
      // bump currentStock — every strict-FIFO consumer (Delivery Challan
      // dispatch, Production, POS) only ever draws from APPROVED batch rows,
      // so ledger-only stock is invisible to them and gets rejected as
      // "Insufficient approved stock" even though currentStock shows
      // plenty. A negative adjustment already goes through recordMovement's
      // FIFO-depletion branch, which consumes real batches, so it needs no
      // such passthrough.
      let receiveAtCost: { unitCost: number; batchNumber: string } | undefined;
      if (difference > 0) {
        const item = await tx.inventoryItem.findUnique({ where: { id: data.itemId }, select: { costPrice: true } });
        receiveAtCost = { unitCost: item?.costPrice || 0, batchNumber: `ADJ-${Date.now()}` };
      }

      return this.recordMovement(tx, {
        itemId: data.itemId,
        type: StockMovementType.ADJUSTMENT,
        quantity: difference,
        transactionUnit: data.unit,
        referenceType: 'ADJUSTMENT',
        note: data.note || 'Physical count adjustment',
        userId: data.userId,
        receiveAtCost,
      });
    };
    return externalTx ? run(externalTx) : prisma.$transaction(run);
  }

  /**
   * Physical count sheet: system-computed stock per item, next to a blank
   * column the reviewer fills in during a stock count. Previously the only
   * reconciliation tool was adjusting one item at a time with no structured
   * "what should I even be counting" worksheet.
   */
  static async getReconciliationSheet(franchiseId: string) {
    const items = await prisma.inventoryItem.findMany({
      where: { franchiseId, isActive: true },
      orderBy: { name: 'asc' }
    });

    return Promise.all(
      items.map(async (item) => ({
        itemId: item.id,
        name: item.name,
        sku: item.sku,
        category: item.category,
        unit: item.unit,
        systemStock: await this.computeStock(item.id)
      }))
    );
  }

  /**
   * Apply a batch of physical counts from a filled-in reconciliation sheet.
   * Each line goes through the same ledger-safe adjustStock() used for a
   * single-item adjustment — this just lets a reviewer submit a whole sheet
   * at once instead of one item at a time.
   */
  static async submitReconciliation(
    entries: { itemId: string; physicalCount: number; note?: string }[],
    userId?: string,
    actor?: AuditActor
  ) {
    // All-or-nothing: a failure on one line no longer leaves the sheet
    // half-applied.
    return prisma.$transaction(async (tx) => {
      const results: { itemId: string; systemStockBefore: number; physicalCount: number; variance: number; result: any }[] = [];
      for (const entry of entries) {
        const before = await this.computeStock(entry.itemId, tx);
        const result = await this.adjustStock({
          itemId: entry.itemId,
          newQuantity: entry.physicalCount,
          note: entry.note || 'Stock reconciliation count',
          userId,
          actor
        }, tx);
        results.push({ itemId: entry.itemId, systemStockBefore: before, physicalCount: entry.physicalCount, variance: entry.physicalCount - before, result });
      }
      return results;
    }, { timeout: 120000 });
  }

  // Core engine: record movement and keep currentStock in sync as cache
  static async recordMovement(
    tx: any,
    data: {
      itemId: string;
      type: string;
      quantity: number;
      baseQty?: number;
      transactionUnit?: string;
      referenceType?: string;
      referenceId?: string;
      note?: string;
      userId?: string;
      warehouseId?: string;
      // Inbound-only: when set on a positive movement, a new InventoryBatch is
      // created at this cost (mirrors what GRN does for raw materials) instead
      // of just bumping currentStock, and the item's costPrice moving average
      // is updated the same way. Lets non-GRN inflows (e.g. finished goods
      // coming out of Production/QC) carry a real lot cost for FIFO to consume
      // later, instead of silently going untracked.
      receiveAtCost?: {
        unitCost: number;
        batchNumber?: string;
        lotNumber?: string;
        mfgDate?: Date | null;
        expDate?: Date | null;
        productBatchId?: string;
        // Finished-goods lots from Packaging: the confirmed run that created
        // the lot, and its Set Price status (always pending at creation).
        productPackagingId?: string;
        pricingStatus?: string;
      };
      // Explicit passthrough for callers that already know the batch/cost
      // (e.g. an adjustment against a specific lot). Ignored when the FIFO
      // depletion or receiveAtCost branches below derive their own values.
      batchId?: string;
      unitCost?: number;
      strictFIFO?: boolean;
      precalculatedFifo?: FifoConsumptionResult;
    }
  ): Promise<{ item: any; fifo?: FifoConsumptionResult }> {
    const itemBefore = await tx.inventoryItem.findUnique({ where: { id: data.itemId } });
    if (!itemBefore) throw new Error(`Inventory item ${data.itemId} not found`);

    let finalBaseQty = data.baseQty !== undefined && data.baseQty !== null ? data.baseQty : data.quantity;
    
    // Normalize transaction quantity to canonical stock units if units differ and baseQty wasn't explicitly supplied
    if (data.baseQty === undefined || data.baseQty === null) {
      if (data.transactionUnit && itemBefore.unit && !areUnitsEquivalent(data.transactionUnit, itemBefore.unit) && data.transactionUnit !== 'UNIT') {
        try {
          if (areUnitsConvertible(data.transactionUnit, itemBefore.unit)) {
            finalBaseQty = convertUnit(data.quantity, data.transactionUnit, itemBefore.unit);
          } else {
            const { convertMeasurement } = require('@businessgroupikasle/erp-units');
            const fromU = normalizeUnit(data.transactionUnit);
            const toU = normalizeUnit(itemBefore.unit);
            finalBaseQty = convertMeasurement(data.quantity, fromU as any, toU as any).toNumber();
          }
        } catch (err: any) {
          throw new Error(`Unit conversion failed for "${itemBefore.name}": ${err.message}`);
        }
      }
    }
    
    // Ensure baseQty is correctly saved in the DB so computeStock works accurately
    const stockChange = finalBaseQty;
    data.baseQty = finalBaseQty;

    const updatedItem = await tx.inventoryItem.update({
      where: { id: data.itemId },
      data: { currentStock: { increment: stockChange } },
    });

    // Every outbound movement (Production/POS/Packaging/etc.) deducts from the
    // oldest non-expired batch first. This used to not exist at all — batches
    // were only ever written at GRN time and never depleted by consumption, so
    // InventoryBatch.currentQty was disconnected from real stock movement. This
    // is best-effort: not all stock is batch-tracked (e.g. opening balances),
    // so it depletes whatever tracked batches exist and silently stops there.
    //
    // The batch/cost this movement resolves to is computed BEFORE the ledger
    // row is written so the row can carry a real Batch ID and unit cost
    // instead of the ledger having to re-derive history on every read.
    let fifo: FifoConsumptionResult | undefined;
    let movementBatchId: string | undefined = data.batchId;
    let movementUnitCost: number | undefined = data.unitCost;
    let consumptionBreakdown: any[] | undefined;

    if (stockChange < 0) {
      if (data.precalculatedFifo) {
        fifo = data.precalculatedFifo;
      } else {
        fifo = await this.depleteBatchesFIFO(tx, data.itemId, Math.abs(stockChange), data.warehouseId);
      }
      const shortfall = Math.abs(stockChange) - fifo.consumedFromBatches;

      if (data.strictFIFO && shortfall > 0.0001) {
        throw new Error('Insufficient approved stock available for dispatch. Stock may be blocked or recalled.');
      }

      // Always-on, regardless of strictFIFO: a shortfall that exists only
      // because part of this item's stock is BLOCKED/RETURNED (an active
      // recall) must never be silently absorbed into the item's aggregate
      // currentStock — that's exactly how POS/dispatch/transfer sold
      // recalled inventory before this check existed (the shortfall was
      // real, but nothing distinguished "no batch tracking exists at all"
      // from "batches exist and are quarantined"). Untracked/legacy items
      // with no batches at all still work exactly as before, since
      // blockedQtyAvailable is 0 for them.
      if (shortfall > 0.0001 && fifo.blockedQtyAvailable > 0) {
        throw new Error('Cannot complete: this item has recalled/blocked stock and there is insufficient non-recalled stock to fulfill the requested quantity.');
      }
      // Selling, producing or sending out: expired, reserved or held lots may
      // not be covered up by the item's total. Only stock that was never
      // kept in lots may fill the gap.
      if (shortfall > 0.0001 && ['SALES_OUT', 'PRODUCTION_OUT', 'TRANSFER_OUT'].includes(data.type)) {
        const lots = await tx.inventoryBatch.findMany({ where: { inventoryItemId: data.itemId, currentQty: { gt: 0.0001 } }, select: { id: true, currentQty: true, status: true, expDate: true } });
        const inLots = lots.reduce((s: number, l: any) => s + l.currentQty, 0);
        if (updatedItem.currentStock + 0.0001 < inLots) {
          const reserved = [...(await this.reservedQtyByLot(tx, lots.map((l: any) => l.id))).values()].reduce((s, q) => s + q, 0);
          const expired = lots.filter((l: any) => l.status === 'EXPIRED' || isLotExpired(l.expDate)).reduce((s: number, l: any) => s + l.currentQty, 0);
          const held = lots.filter((l: any) => !['APPROVED', 'EXPIRED'].includes(l.status) && !isLotExpired(l.expDate)).reduce((s: number, l: any) => s + l.currentQty, 0);
          const why = [[expired, 'expired'], [reserved, 'reserved for orders'], [held, 'on hold']].filter(([q]) => (q as number) > 0.0001).map(([q, label]) => `${Math.round((q as number) * 1000) / 1000} ${label}`);
          if (why.length) {
            const usable = Math.max(0, Math.round((Math.abs(stockChange) - shortfall) * 1000) / 1000);
            throw new AppError(`Not enough usable stock of "${updatedItem.name}". Usable: ${usable} ${updatedItem.unit || ''}, needed: ${Math.round(Math.abs(stockChange) * 1000) / 1000} (${why.join(', ')}).`, 400);
          }
        }
      }

      // Only unambiguous when everything came from a single lot — a
      // movement that spans multiple batches has no single Batch ID to
      // report, so it's left null rather than picking one arbitrarily.
      if (fifo.consumptions.length === 1) movementBatchId = fifo.consumptions[0].batchId;
      // A movement that spans multiple lots has no single Batch ID (above),
      // which used to make it impossible to trace which ProductBatch(es) a
      // sale/dispatch actually drew from — see the field comment on
      // StockMovement.consumptionBreakdown. Persist the full breakdown in
      // that case, mirroring bulkBreakdown/batchBreakdown elsewhere.
      if (fifo.consumptions.length > 1) consumptionBreakdown = fifo.consumptions;
      movementUnitCost = fifo.consumedFromBatches > 0 ? fifo.unitCost : (updatedItem.costPrice || 0);
    } else if (stockChange > 0 && data.receiveAtCost) {
      const priorStock = updatedItem.currentStock - stockChange;
      const priorQty = Math.max(0, priorStock);
      const priorCost = updatedItem.costPrice || 0;
      const newCostPrice = priorQty + stockChange > 0
        ? ((priorQty * priorCost) + (stockChange * data.receiveAtCost.unitCost)) / (priorQty + stockChange)
        : data.receiveAtCost.unitCost;

      const newBatch = await tx.inventoryBatch.create({
        data: {
          inventoryItemId: data.itemId,
          batchNumber: data.receiveAtCost.batchNumber || `B-${Date.now()}`,
          lotNumber: data.receiveAtCost.lotNumber,
          mfgDate: data.receiveAtCost.mfgDate,
          expDate: data.receiveAtCost.expDate,
          initialQty: stockChange,
          currentQty: stockChange,
          unitCost: data.receiveAtCost.unitCost,
          productBatchId: data.receiveAtCost.productBatchId,
          warehouseId: data.warehouseId || null,
          status: 'APPROVED',
          ...(data.receiveAtCost.productPackagingId ? { productPackagingId: data.receiveAtCost.productPackagingId } : {}),
          ...(data.receiveAtCost.pricingStatus ? { pricingStatus: data.receiveAtCost.pricingStatus } : {}),
        },
      });
      movementBatchId = newBatch.id;
      movementUnitCost = data.receiveAtCost.unitCost;

      await tx.inventoryItem.update({
        where: { id: data.itemId },
        data: { costPrice: newCostPrice },
      });
    } else if (movementUnitCost === undefined) {
      // No FIFO consumption and no fresh receipt (e.g. a plain ADJUSTMENT or
      // an opening balance) — fall back to the item's own moving-average
      // cost so the ledger still has a usable valuation figure.
      movementUnitCost = updatedItem.costPrice || 0;
    }

    await tx.stockMovement.create({
      data: {
        itemId: data.itemId,
        movementType: data.type as any,
        quantity: data.quantity,
        baseQty: data.baseQty,
        transactionUnit: data.transactionUnit,
        referenceType: data.referenceType,
        referenceId: data.referenceId,
        note: data.note,
        createdBy: data.userId,
        warehouseId: data.warehouseId ? (data.warehouseId.trim() || null) : null,
        batchId: movementBatchId || null,
        unitCost: movementUnitCost,
        consumptionBreakdown: consumptionBreakdown as any,
      },
    });

    return { item: updatedItem, fifo };
  }

  // Consumes the oldest non-expired batches first and reports exactly which
  // batches (and at what cost) covered the requested quantity, so callers can
  // persist the real lot cost instead of losing it once currentQty is decremented.
  // When warehouseId is given, only batches received into that warehouse (or
  // legacy batches with no warehouse on record, kept available everywhere so
  // pre-existing stock doesn't just disappear) are eligible — production in
  // warehouse A can't silently draw from stock that's physically in warehouse B.
  static async depleteBatchesFIFO(tx: any, itemId: string, quantity: number, warehouseId?: string): Promise<FifoConsumptionResult> {
    let remaining = quantity;
    // Row-locked (FOR UPDATE), not a plain findMany: without this, a sale
    // can read a batch as APPROVED, a concurrent recall can commit BLOCKED
    // on that same row a moment later, and this transaction's later
    // per-batch `update` below (unconditioned on status, since it only
    // matches by id) would still go through — selling recalled stock
    // despite the recall having already committed. FOR UPDATE forces this
    // transaction and initiateRecall/blockSales's UPDATEs on the same rows
    // to serialize: whichever acquires the row lock first wins, and Postgres
    // re-checks this WHERE clause against the row's latest committed state
    // before returning it, so a row that lost the race and got BLOCKED in
    // between is correctly excluded here rather than silently consumed.
    const warehouseFilter = warehouseId
      ? Prisma.sql`AND ("warehouseId" = ${warehouseId} OR "warehouseId" IS NULL)`
      : Prisma.sql``;
    const batches: Array<{ id: string; batchNumber: string; billNumber: string | null; productBatchId: string | null; currentQty: number; unitCost: number | null }> = await tx.$queryRaw(Prisma.sql`
      SELECT id, "batchNumber", "billNumber", "productBatchId", "currentQty", "unitCost"
      FROM "InventoryBatch"
      WHERE "inventoryItemId" = ${itemId}
        AND "currentQty" > 0
        AND status = 'APPROVED'
        AND ("expDate" IS NULL OR "expDate" >= ${expiryCutoff()})
        ${warehouseFilter}
      ORDER BY "mfgDate" ASC, "createdAt" ASC
      FOR UPDATE
    `);

    let totalCost = 0;
    const consumptions: FifoConsumption[] = [];
    // Stock reserved for an order is not free to take.
    const reservedByLot = await this.reservedQtyByLot(tx, batches.map(b => b.id));
    for (const batch of batches) {
      if (remaining <= 0) break;
      const consumeQty = Math.min(Math.max(0, batch.currentQty - (reservedByLot.get(batch.id) || 0)), remaining);
      if (consumeQty <= 0.0000001) continue;
      await tx.inventoryBatch.update({
        where: { id: batch.id },
        data: { currentQty: batch.currentQty - consumeQty }
      });
      const unitCost = batch.unitCost || 0;
      const lineCost = consumeQty * unitCost;
      totalCost += lineCost;
      remaining -= consumeQty;
      consumptions.push({
        batchId: batch.id,
        // Real Purchase Bill reference when this lot came from a GRN;
        // falls back to batchNumber for production/QC/packaging-created
        // bulk & retail lots (which have no purchase bill) and for older
        // rows recorded before billNumber existed.
        billNumber: batch.billNumber || batch.batchNumber,
        productBatchId: batch.productBatchId,
        qty: consumeQty,
        unitCost,
        totalCost: lineCost,
      });
    }

    const consumedFromBatches = quantity - remaining;

    // Only queried when FIFO didn't fully cover the request — the common
    // case (fully satisfied from APPROVED stock) skips this entirely.
    let blockedQtyAvailable = 0;
    if (remaining > 0.0001) {
      const blockedBatches = await tx.inventoryBatch.findMany({
        where: {
          inventoryItemId: itemId,
          currentQty: { gt: 0 },
          status: { in: ['BLOCKED', 'RETURNED'] },
          ...(warehouseId ? { OR: [{ warehouseId }, { warehouseId: null }] } : {}),
        },
        select: { currentQty: true },
      });
      blockedQtyAvailable = blockedBatches.reduce((s: number, b: any) => s + b.currentQty, 0);
    }

    return {
      consumptions,
      consumedFromBatches,
      totalCost,
      // Blended cost per unit across whatever batches were actually drawn from.
      // Untracked remainder (no batch left to draw from) is excluded — callers
      // that need a full-quantity cost should fall back to costPrice for it.
      unitCost: consumedFromBatches > 0 ? totalCost / consumedFromBatches : 0,
      blockedQtyAvailable,
    };
  }

  // Sellable lots of one item for a normal sale — the same eligibility
  // depleteBatchesFIFO uses (APPROVED, stock left, not expired). Expired,
  // blocked/recalled, QC-hold, rejected and returned lots are excluded.
  static async getSellableBatches(tx: any, itemId: string) {
    return tx.inventoryBatch.findMany({
      where: {
        inventoryItemId: itemId,
        currentQty: { gt: 0 },
        status: 'APPROVED',
        OR: [{ expDate: null }, { expDate: { gte: expiryCutoff() } }],
      },
      select: { id: true, batchNumber: true, currentQty: true, expDate: true, mfgDate: true, warehouseId: true },
      orderBy: [{ mfgDate: 'asc' }, { createdAt: 'asc' }],
    });
  }

  // Deducts `quantity` from the operator-selected lot (every sellable
  // InventoryBatch row of this item carrying that batchNumber, oldest
  // first) instead of plain FIFO, and returns the consumption in the same
  // shape depleteBatchesFIFO does so recordMovement can take it as
  // precalculatedFifo. Rows are locked FOR UPDATE for the same recall-race
  // reason as depleteBatchesFIFO. Throws — never goes negative or silently
  // spills into other lots — when the lot can't cover the quantity.
  static async depleteNamedBatch(tx: any, itemId: string, batchNumber: string, quantity: number): Promise<FifoConsumptionResult> {
    const batches: Array<{ id: string; batchNumber: string; billNumber: string | null; productBatchId: string | null; currentQty: number; unitCost: number | null }> = await tx.$queryRaw(Prisma.sql`
      SELECT id, "batchNumber", "billNumber", "productBatchId", "currentQty", "unitCost"
      FROM "InventoryBatch"
      WHERE "inventoryItemId" = ${itemId}
        AND "batchNumber" = ${batchNumber}
        AND "currentQty" > 0
        AND status = 'APPROVED'
        AND ("expDate" IS NULL OR "expDate" >= ${expiryCutoff()})
      ORDER BY "mfgDate" ASC, "createdAt" ASC
      FOR UPDATE
    `);

    const available = batches.reduce((s, b) => s + b.currentQty, 0);
    if (available + 0.0001 < quantity) {
      throw new Error(`Batch "${batchNumber}" has insufficient stock. Available: ${available}, Required: ${quantity}.`);
    }

    let remaining = quantity;
    let totalCost = 0;
    const consumptions: FifoConsumption[] = [];
    for (const batch of batches) {
      if (remaining <= 0.0001) break;
      const consumeQty = Math.min(batch.currentQty, remaining);
      await tx.inventoryBatch.update({
        where: { id: batch.id },
        data: { currentQty: batch.currentQty - consumeQty }
      });
      const unitCost = batch.unitCost || 0;
      const lineCost = consumeQty * unitCost;
      totalCost += lineCost;
      remaining -= consumeQty;
      consumptions.push({
        batchId: batch.id,
        billNumber: batch.billNumber || batch.batchNumber,
        productBatchId: batch.productBatchId,
        qty: consumeQty,
        unitCost,
        totalCost: lineCost,
      });
    }

    return {
      consumptions,
      consumedFromBatches: quantity,
      totalCost,
      unitCost: quantity > 0 ? totalCost / quantity : 0,
      blockedQtyAvailable: 0,
    };
  }

  // Quantity of each lot held by ACTIVE franchise-order reservations
  // (reserved − consumed − released). Reserved stock is never sellable from
  // a lot selection, so lot availability is currentQty minus this.
  static async reservedQtyByLot(tx: any, lotIds: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (!lotIds.length) return out;
    const rows = await tx.inventoryReservationAllocation.groupBy({
      by: ['inventoryBatchId'],
      where: { inventoryBatchId: { in: lotIds }, reservation: { status: 'ACTIVE' } },
      _sum: { reservedQty: true, consumedQty: true, releasedQty: true },
    });
    for (const r of rows) {
      out.set(r.inventoryBatchId, Math.max(0, (r._sum.reservedQty || 0) - (r._sum.consumedQty || 0) - (r._sum.releasedQty || 0)));
    }
    return out;
  }

  // Deducts `quantity` from one operator-selected finished-goods lot (a
  // single InventoryBatch row, by id) and returns the consumption in the
  // depleteBatchesFIFO shape, for recordMovement's precalculatedFifo — so the
  // movement carries this lot's id and cost and a later return restores to
  // it. The row is locked FOR UPDATE (same recall race as depleteBatchesFIFO)
  // and re-checked under the lock: it must belong to `itemId`, be APPROVED,
  // unexpired, and cover the quantity net of active reservations. Never goes
  // negative and never spills into another lot.
  static async depleteLot(tx: any, itemId: string, lotId: string, quantity: number): Promise<FifoConsumptionResult> {
    const rows: Array<{ id: string; inventoryItemId: string; batchNumber: string; lotNumber: string | null; billNumber: string | null; productBatchId: string | null; currentQty: number; unitCost: number | null; status: string; expDate: Date | null }> = await tx.$queryRaw(Prisma.sql`
      SELECT id, "inventoryItemId", "batchNumber", "lotNumber", "billNumber", "productBatchId", "currentQty", "unitCost", status::text AS status, "expDate"
      FROM "InventoryBatch"
      WHERE id = ${lotId}
      FOR UPDATE
    `);
    const lot = rows[0];
    const label = lot ? (lot.lotNumber || lot.batchNumber) : lotId;
    if (!lot || lot.inventoryItemId !== itemId) throw new Error(`Lot ${label} does not belong to this product's stock.`);
    if (lot.status !== 'APPROVED') throw new Error(`Lot ${label} is ${lot.status.replace(/_/g, ' ')} and cannot be sold.`);
    if (isLotExpired(lot.expDate)) throw new Error(`Lot ${label} has expired and cannot be sold.`);
    const reserved = (await this.reservedQtyByLot(tx, [lot.id])).get(lot.id) || 0;
    const available = Math.max(0, lot.currentQty - reserved);
    if (available + 0.0001 < quantity) {
      throw new Error(`Lot ${label} has insufficient stock. Available: ${Math.round(available * 1000) / 1000}${reserved > 0 ? ` (after ${reserved} reserved)` : ''}, Required: ${quantity}.`);
    }
    await tx.inventoryBatch.update({ where: { id: lot.id }, data: { currentQty: lot.currentQty - quantity } });
    const unitCost = lot.unitCost || 0;
    return {
      consumptions: [{
        batchId: lot.id,
        billNumber: lot.billNumber || lot.batchNumber,
        productBatchId: lot.productBatchId,
        qty: quantity,
        unitCost,
        totalCost: quantity * unitCost,
      }],
      consumedFromBatches: quantity,
      totalCost: quantity * unitCost,
      unitCost,
      blockedQtyAvailable: 0,
    };
  }

  /** The lots (and their cost) that one document took out of an item, from its stock movements. */
  static async issuedLots(tx: any, itemId: string, referenceType: string, referenceId: string): Promise<Array<{ batchId: string | null; qty: number; unitCost: number }>> {
    const moves = await tx.stockMovement.findMany({ where: { itemId, referenceType, referenceId, quantity: { lt: 0 } }, orderBy: { createdAt: 'asc' } });
    const layers: Array<{ batchId: string | null; qty: number; unitCost: number }> = [];
    for (const m of moves) {
      const total = Math.abs(m.baseQty ?? m.quantity);
      const parts = Array.isArray(m.consumptionBreakdown) && m.consumptionBreakdown.length
        ? (m.consumptionBreakdown as any[]).map(p => ({ batchId: p.batchId || null, qty: Number(p.qty) || 0, unitCost: Number(p.unitCost) || 0 }))
        : [{ batchId: m.batchId || null, qty: total, unitCost: m.unitCost || 0 }];
      const listed = parts.reduce((s, p) => s + p.qty, 0);
      if (total - listed > 0.0001) parts.push({ batchId: null, qty: total - listed, unitCost: m.unitCost || 0 });
      // One lot sent on several lines is still one lot.
      for (const p of parts) {
        const same = layers.find(l => l.batchId === p.batchId && Math.abs(l.unitCost - p.unitCost) < 0.0001);
        if (same) same.qty += p.qty; else layers.push(p);
      }
    }
    return layers;
  }

  /**
   * Receives goods another branch sent, as the same lots: batch and lot
   * number, dates and cost come along. What was never in a lot arrives as
   * plain stock. `quantity` is in the sender's stock unit.
   */
  static async receiveIssuedLots(tx: any, data: { alreadyReceived?: number; toItemId: string; fromItemId: string; quantity: number; type: string; referenceType: string; referenceId: string; note?: string; userId?: string; warehouseId?: string; /** When the goods left under another reference type than they arrive with. */ issueType?: string }) {
    const common = { itemId: data.toItemId, type: data.type, referenceType: data.referenceType, referenceId: data.referenceId, note: data.note, userId: data.userId, warehouseId: data.warehouseId };
    let left = data.quantity;
    let skip = data.alreadyReceived || 0;
    for (const layer of await this.issuedLots(tx, data.fromItemId, data.issueType || data.referenceType, data.referenceId)) {
      const skipped = Math.min(skip, layer.qty);
      skip -= skipped;
      const qty = Math.min(left, layer.qty - skipped);
      if (qty <= 0.0000001) continue;
      const lot = layer.batchId ? await tx.inventoryBatch.findUnique({ where: { id: layer.batchId } }) : null;
      if (!lot) continue;
      await this.recordMovement(tx, { ...common, quantity: qty, receiveAtCost: {
        unitCost: layer.unitCost, batchNumber: lot.batchNumber, lotNumber: lot.lotNumber || undefined,
        mfgDate: lot.mfgDate, expDate: lot.expDate, productBatchId: lot.productBatchId || undefined,
      } });
      left -= qty;
    }
    if (left > 0.0000001) {
      const [from, to] = await Promise.all([data.fromItemId, data.toItemId].map(id => tx.inventoryItem.findUnique({ where: { id }, select: { costPrice: true } })));
      if (!(to?.costPrice > 0) && from?.costPrice > 0) await tx.inventoryItem.update({ where: { id: data.toItemId }, data: { costPrice: from.costPrice } });
      await this.recordMovement(tx, { ...common, quantity: left, unitCost: from?.costPrice || undefined });
    }
  }

  // Phase 3 (Sales/POS Return cost reversal): the inbound counterpart to
  // depleteBatchesFIFO — given a pre-computed layer allocation (batchId +
  // qty + unitCost per layer, already resolved by the caller by replaying
  // the ORIGINAL sale's own FIFO consumption order — see
  // SalesService._computeReturnFifoAllocation), credits each layer back to
  // its own originating InventoryBatch row by id (preserving that batch's
  // own recorded cost/expiry/lot identity exactly), incrementing
  // currentStock once for the total, and writing ONE StockMovement summarizing
  // the restock at the historical allocated cost(s) — never the item's
  // current moving-average costPrice.
  //
  // `itemId` is the TARGET InventoryItem this stock is landing on (the
  // return's own franchise/HQ scope, per FranchiseService.toInventoryScopeId
  // — untouched by this method). A layer's batchId is only reused when that
  // batch genuinely belongs to `itemId` — in the rare case a return's
  // franchise scope differs from the original sale's operating-branch scope
  // (e.g. a franchise-party POS sale processed at HQ), the original batch
  // physically belongs to a DIFFERENT InventoryItem and must never be
  // mutated on this item's behalf; a new batch is created instead, still at
  // the historical allocated unitCost (never current cost). This is the
  // same "batch row genuinely no longer exists" fallback the spec
  // describes, generalized to also cover "exists, but not on this item."
  static async restoreToBatches(tx: any, data: {
    itemId: string;
    allocation: Array<{ batchId: string | null; qty: number; unitCost: number }>;
    movementType: string;
    referenceType?: string;
    referenceId?: string;
    note?: string;
    userId?: string;
    warehouseId?: string | null;
  }): Promise<{ item: any; movement: any } | null> {
    const layers = (data.allocation || []).filter(l => l && l.qty > 0.0000001);
    if (!layers.length) return null;

    let totalQty = 0;
    let totalCost = 0;
    const appliedLayers: Array<{ batchId: string | null; qty: number; unitCost: number; totalCost: number }> = [];

    for (const layer of layers) {
      const unitCost = layer.unitCost || 0;
      let restoredToBatchId: string | null = null;

      if (layer.batchId) {
        const updated = await tx.inventoryBatch.updateMany({
          where: { id: layer.batchId, inventoryItemId: data.itemId },
          data: { currentQty: { increment: layer.qty } },
        });
        if (updated.count > 0) restoredToBatchId = layer.batchId;
      }

      if (!restoredToBatchId) {
        // Original batch row genuinely gone, or belongs to a different
        // InventoryItem (cross-scope return) — create a fresh lot at the
        // historical allocated cost, never at this item's current costPrice.
        const newBatch = await tx.inventoryBatch.create({
          data: {
            inventoryItemId: data.itemId,
            batchNumber: `RETURN-${Date.now()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`,
            initialQty: layer.qty,
            currentQty: layer.qty,
            unitCost,
            warehouseId: data.warehouseId || null,
            status: 'APPROVED',
          },
        });
        restoredToBatchId = newBatch.id;
      }

      totalQty += layer.qty;
      totalCost += layer.qty * unitCost;
      appliedLayers.push({ batchId: restoredToBatchId, qty: layer.qty, unitCost, totalCost: Math.round(layer.qty * unitCost * 100) / 100 });
    }

    if (totalQty <= 0.0000001) return null;

    const item = await tx.inventoryItem.update({
      where: { id: data.itemId },
      data: { currentStock: { increment: totalQty } },
    });

    const blendedUnitCost = totalQty > 0 ? totalCost / totalQty : 0;
    const singleLayer = appliedLayers.length === 1;

    const movement = await tx.stockMovement.create({
      data: {
        itemId: data.itemId,
        movementType: data.movementType as any,
        quantity: totalQty,
        baseQty: totalQty,
        referenceType: data.referenceType,
        referenceId: data.referenceId,
        note: data.note,
        createdBy: data.userId,
        warehouseId: data.warehouseId || null,
        batchId: singleLayer ? appliedLayers[0].batchId : null,
        unitCost: blendedUnitCost,
        consumptionBreakdown: appliedLayers.length > 1 ? (appliedLayers as any) : null,
      },
    });

    try {
      await AlertService.reconcileInventoryAlert(data.itemId, tx);
    } catch (e) {
      console.error('[AlertService] Failed to reconcile item alert:', e);
    }

    return { item, movement };
  }

  // Helper for unit conversion engine
  static async convertUnitToBase(itemId: string, unitIdOrName: string, enteredQty: number, tx: any = prisma): Promise<{ requiredBaseQty: number; unitId?: string }> {
    const item = await tx.inventoryItem.findUnique({
      where: { id: itemId },
      include: { baseUnit: true, conversions: { include: { unit: true } } }
    });

    if (!item) throw new Error("Item not found");
    
    // 1. If no unit requested, or requested unit is equivalent to the item's unit (e.g. PC vs PCS, KG vs KGS, pkt vs packet):
    // 1:1 conversion factor
    if (!unitIdOrName || unitIdOrName === "NONE" || areUnitsEquivalent(unitIdOrName, item.unit)) {
      return { requiredBaseQty: enteredQty };
    }
    
    // 2. Look for conversion in item.conversions
    const conversion = item.conversions.find((c: any) => 
      c.unitId === unitIdOrName || 
      areUnitsEquivalent(c.unit.name, unitIdOrName) || 
      areUnitsEquivalent(c.unit.shortName, unitIdOrName) ||
      c.unit.name.toLowerCase() === unitIdOrName.toLowerCase() || 
      c.unit.shortName.toLowerCase() === unitIdOrName.toLowerCase()
    );
    
    if (conversion) {
      return { requiredBaseQty: enteredQty * conversion.multiplier, unitId: conversion.unit.id };
    }
    
    // 3. If requested unit is explicitly the base unit
    if (item.baseUnit && (
      item.baseUnit.id === unitIdOrName || 
      areUnitsEquivalent(item.baseUnit.name, unitIdOrName) || 
      areUnitsEquivalent(item.baseUnit.shortName, unitIdOrName) ||
      item.baseUnit.name.toLowerCase() === unitIdOrName.toLowerCase() || 
      item.baseUnit.shortName.toLowerCase() === unitIdOrName.toLowerCase()
    )) {
      return { requiredBaseQty: enteredQty, unitId: item.baseUnit.id };
    }
    
    // 4. Standard physical unit conversion (mass <-> mass, volume <-> volume)
    if (item.unit && areUnitsConvertible(unitIdOrName, item.unit)) {
      const convertedQty = convertUnit(enteredQty, unitIdOrName, item.unit);
      return { requiredBaseQty: convertedQty };
    }
    
    throw new Error(`No unit conversion found for item ${item.name} to unit ${unitIdOrName}`);
  }

  static async getMovements(filters: any) {
    return prisma.stockMovement.findMany({
      where: filters,
      include: { item: true },
      orderBy: { createdAt: 'desc' },
    });
  }

  static async getAlerts(franchiseId?: string, options: { category?: ItemCategory; asOfDate?: string } = {}) {
    const items = await this.getInventory(franchiseId, false, undefined, options.category, options.asOfDate);
    return items.filter(item => {
      if(item.category==='FINISHED_GOOD')return item.stockStatus==='LOW_STOCK' || item.stockStatus==='OUT_OF_STOCK';
      const minStock = Number(item.minimumStock || 0);
      return minStock > 0 && item.currentStock < minStock;
    }).map(item => {
      // Preserve the stored item minimum; only the report's effective minimum
      // follows the global Finished Goods setting. Never write SKU minimums.
      const minimumStock = item.lowStockThreshold;
      const stockStatus = item.stockStatus ?? (item.currentStock <= 0 ? 'OUT_OF_STOCK' : 'LOW_STOCK');
      return { ...item, itemMinimumStock: item.minimumStock, minimumStock, minStock: minimumStock,
        shortfall: Math.max(0, minimumStock - item.currentStock), stockStatus, status: stockStatus };
    });
  }

  // Storage lives at the warehouse level, not the franchise level — franchiseId
  // is only an optional extra filter (multi-tenant safety), never required.
  // When warehouseId is given, stock is scoped to that warehouse (matching
  // what a GRN actually tagged its received quantity with); otherwise it's
  // the item's total across every warehouse, same number Item Master shows.
  // category defaults to RAW_MATERIAL to preserve this endpoint's original
  // behavior for existing callers; pass 'ALL' to see every category instead.
  static async getRawMaterialStockSummary(warehouseId?: string, franchiseId?: string, category?: ItemCategory | 'ALL') {
    const items = await prisma.inventoryItem.findMany({
      where: {
        ...(franchiseId ? { franchiseId } : {}),
        isActive: true,
        ...(category === 'ALL' ? {} : { category: category || ItemCategory.RAW_MATERIAL })
      },
      orderBy: { name: 'asc' }
    });
    const itemIds = items.map(i => i.id);

    // Pulled once for every item instead of one computeWarehouseStock() call
    // per item per warehouse — same "which warehouse actually has this
    // stock" logic, just batched so the page stays fast with a real catalog.
    const [allMovements, allWarehouses, allFranchises] = await Promise.all([
      prisma.stockMovement.findMany({
        where: { itemId: { in: itemIds } },
        select: { itemId: true, quantity: true, baseQty: true, warehouseId: true }
      }),
      warehouseId ? Promise.resolve([]) : prisma.warehouse.findMany({ select: { id: true, name: true } }),
      prisma.franchise.findMany({ select: { id: true, primaryWarehouseId: true } })
    ]);
    const primaryWarehouseByFranchise = new Map(allFranchises.map(f => [f.id, f.primaryWarehouseId]));
    const movementsByItem = new Map<string, typeof allMovements>();
    for (const m of allMovements) {
      if (!movementsByItem.has(m.itemId)) movementsByItem.set(m.itemId, []);
      movementsByItem.get(m.itemId)!.push(m);
    }

    const thirtyDaysFromNow = new Date();
    thirtyDaysFromNow.setDate(thirtyDaysFromNow.getDate() + 30);
    // Expired / held lot stock in this warehouse — counted in the ledger but
    // never usable, so not part of usableStock (what Production checks).
    const unusable = await PurchaseLotsService.getUnusableLotQty(itemIds, warehouseId);

    const summary = await Promise.all(items.map(async item => {
      const itemMovements = movementsByItem.get(item.id) || [];
      const primaryWarehouseId = item.franchiseId ? primaryWarehouseByFranchise.get(item.franchiseId) : undefined;
      const sumFor = (targetWarehouseId?: string) => itemMovements.reduce((acc, m) => {
        if (targetWarehouseId) {
          const effectiveWarehouseId = m.warehouseId || primaryWarehouseId;
          if (effectiveWarehouseId !== targetWarehouseId) return acc;
        }
        return acc + (m.baseQty !== null ? m.baseQty : m.quantity);
      }, 0);

      const availableStock = sumFor(warehouseId);

      // Only computed for the "all warehouses" view — tells you exactly
      // which warehouse(s) this item's stock is actually sitting in, instead
      // of having to flip through every warehouse filter to find it.
      const warehouseBreakdown = warehouseId
        ? undefined
        : allWarehouses
            .map(w => ({ warehouseId: w.id, warehouseName: w.name, qty: sumFor(w.id) }))
            .filter(b => Math.abs(b.qty) > 0.001);

      const reserved = await prisma.productionItem.aggregate({
        where: {
          inventoryItemId: item.id,
          production: {
            status: { in: ['PENDING', 'IN_PROGRESS'] }
          }
        },
        _sum: { usedQuantity: true }
      });
      const reservedStock = reserved._sum.usedQuantity || 0;

      const nearExpiry = await prisma.inventoryBatch.aggregate({
        where: {
          inventoryItemId: item.id,
          expDate: {
            gte: new Date(),
            lte: thirtyDaysFromNow
          },
          currentQty: { gt: 0 }
        },
        _sum: { currentQty: true }
      });
      const nearExpiryStock = nearExpiry._sum.currentQty || 0;

      const damaged = await prisma.stockMovement.aggregate({
        where: {
          itemId: item.id,
          movementType: 'WASTE_OUT',
          OR: [
            { note: { contains: 'damage', mode: 'insensitive' } },
            { note: 'WASTE_DAMAGED' }
          ]
        },
        _sum: { quantity: true }
      });
      const damagedStock = Math.abs(damaged._sum.quantity || 0);

      return {
        id: item.id,
        name: item.name,
        sku: item.sku,
        unit: item.unit,
        minimumStock: item.minimumStock,
        costPrice: item.costPrice || 0,
        availableStock,
        // Stock that can actually be used: ledger stock minus expired and
        // held (QC hold / blocked / returned) lot stock. Expiry date D means
        // expired from D itself (see lot-eligibility.ts).
        usableStock: ((u) => (u < 0.0005 ? 0 : u))(availableStock - (unusable.get(item.id)?.expired || 0) - (unusable.get(item.id)?.held || 0)),
        expiredStock: unusable.get(item.id)?.expired || 0,
        heldStock: unusable.get(item.id)?.held || 0,
        reservedStock,
        nearExpiryStock,
        damagedStock,
        warehouseBreakdown
      };
    }));

    return summary;
  }

  // Scoped by warehouse (where the material actually left from), not
  // franchise. franchiseId is kept as an optional secondary filter only.
  // Same 'ALL' opt-out convention as getRawMaterialStockSummary above.
  static async getRawMaterialConsumption(
    warehouseId?: string,
    franchiseId?: string,
    category?: ItemCategory | 'ALL',
    startDate?: string,
    endDate?: string
  ) {
    const createdAtFilter: any = {};
    if (startDate) createdAtFilter.gte = new Date(startDate.includes('T') ? startDate : `${startDate}T00:00:00.000`);
    if (endDate) createdAtFilter.lte = new Date(endDate.includes('T') ? endDate : `${endDate}T23:59:59.999`);

    const movements = await prisma.stockMovement.findMany({
      where: {
        item: {
          ...(franchiseId ? { franchiseId } : {}),
          ...(category === 'ALL' ? {} : { category: category || ItemCategory.RAW_MATERIAL })
        },
        movementType: { in: ['PRODUCTION_OUT', 'WASTE_OUT', 'ADJUSTMENT'] },
        quantity: { lt: 0 },
        ...(warehouseId ? { OR: [{ warehouseId }, { warehouseId: null }] } : {}),
        ...(startDate || endDate ? { createdAt: createdAtFilter } : {})
      },
      include: {
        item: true,
        batch: { select: { id: true, batchNumber: true, lotNumber: true } }
      },
      orderBy: { createdAt: 'desc' }
    });

    const productionIds = Array.from(
      new Set(
        movements
          .filter(m => m.movementType === 'PRODUCTION_OUT' && m.referenceType === 'PRODUCTION' && m.referenceId)
          .map(m => m.referenceId as string)
      )
    );

    const productBatches = productionIds.length
      ? await prisma.productBatch.findMany({
          where: { productionId: { in: productionIds } },
          select: { productionId: true, batchCode: true }
        })
      : [];
    const batchCodeByProductionId = new Map(
      productBatches.filter(pb => pb.productionId).map(pb => [pb.productionId!, pb.batchCode])
    );

    return movements.map(m => {
      let consumptionType = 'Production Consumption';
      if (m.movementType === 'WASTE_OUT' && m.note?.toLowerCase().includes('expire')) {
        consumptionType = 'Expiry';
      } else if (m.movementType === 'WASTE_OUT') {
        consumptionType = 'Damage';
      } else if (m.movementType === 'ADJUSTMENT') {
        consumptionType = 'Manual Adjustment';
      }

      const qty = Math.abs(m.baseQty !== null && m.baseQty !== undefined ? m.baseQty : m.quantity);
      const value = qty * (m.item.costPrice || 0);
      const batchCode = (m.referenceId && batchCodeByProductionId.get(m.referenceId)) || m.batch?.batchNumber || undefined;

      return {
        id: m.id,
        date: m.createdAt,
        itemName: m.item.name,
        sku: m.item.sku,
        unit: m.item.unit,
        quantity: qty,
        consumptionType,
        batchCode,
        value,
        notes: m.note || ''
      };
    });
  }

  // Chronological stock ledger across every item category (Raw Material,
  // Packaging, Semi-Finished, Finished Good) — previously hardcoded to
  // RAW_MATERIAL only, which meant finished-goods stock movements (e.g. QC
  // acceptance into inventory) never showed up here. `category` is now an
  // optional narrowing filter, not a fixed scope.
  static async getInventoryLedger(franchiseId: string | undefined, itemId?: string, category?: ItemCategory) {
    const movements = await prisma.stockMovement.findMany({
      where: {
        item: {
          franchiseId,
          ...(category ? { category } : {}),
          ...(itemId ? { id: itemId } : {})
        }
      },
      include: {
        item: true,
        warehouse: { select: { id: true, name: true } },
        batch: { select: { id: true, batchNumber: true, lotNumber: true } }
      },
      orderBy: { createdAt: 'asc' }
    });

    // Resolve createdBy (a raw User.id) to a display name, and referenceId to
    // a human document number, in a handful of batched lookups instead of
    // showing the stored UUIDs directly — this is purely a read-time
    // presentation step and doesn't touch what recordMovement() writes.
    const userIds = Array.from(new Set(
      movements.map(m => m.createdBy).filter((id): id is string => !!id && id.toLowerCase() !== 'system')
    ));
    const users = userIds.length
      ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, fullName: true } })
      : [];
    const userNameById = new Map(users.map(u => [u.id, u.fullName]));

    const grnIds = Array.from(new Set(
      movements.filter(m => m.referenceType === 'GRN').map(m => m.referenceId).filter((id): id is string => !!id)
    ));
    const grns = grnIds.length
      ? await prisma.goodsReceipt.findMany({ where: { id: { in: grnIds } }, select: { id: true, procurementOrder: { select: { poNumber: true } } } })
      : [];
    const poNumberByGrnId = new Map(grns.map(g => [g.id, g.procurementOrder?.poNumber]));

    const franchiseOrderIds = Array.from(new Set(
      movements.filter(m => m.referenceType === 'FRANCHISE_ORDER').map(m => m.referenceId).filter((id): id is string => !!id)
    ));
    const franchiseOrders = franchiseOrderIds.length
      ? await prisma.franchiseOrder.findMany({ where: { id: { in: franchiseOrderIds } }, select: { id: true, orderNumber: true } })
      : [];
    const orderNumberById = new Map(franchiseOrders.map(o => [o.id, o.orderNumber]));

    const returnIds = Array.from(new Set(
      movements.filter(m => m.referenceType === 'PURCHASE_RETURN' || m.referenceType === 'RETURN').map(m => m.referenceId).filter((id): id is string => !!id)
    ));
    const returns = returnIds.length
      ? await prisma.purchaseReturn.findMany({ where: { id: { in: returnIds } }, select: { id: true, returnNumber: true } })
      : [];
    const returnNumberById = new Map(returns.map(r => [r.id, r.returnNumber]));

    const uuidPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

    const runningBalances = new Map<string, number>();
    const ledger = movements.map(m => {
      const qty = m.baseQty !== null && m.baseQty !== undefined ? m.baseQty : m.quantity;
      const currentBal = runningBalances.get(m.itemId) || 0;
      const newBal = currentBal + qty;
      runningBalances.set(m.itemId, newBal);

      let transactionType = 'Other';
      if (m.movementType === 'PURCHASE_IN') transactionType = 'GRN Inward';
      else if (m.movementType === 'PRODUCTION_OUT') transactionType = 'Production Outward';
      else if (m.movementType === 'PRODUCTION_IN') transactionType = 'Production Inward (QC Approved)';
      else if (m.movementType === 'WASTE_OUT') {
        if (m.note?.toLowerCase().includes('expire')) transactionType = 'Expiry Outward';
        else if (m.note?.toLowerCase().includes('damage')) transactionType = 'Damage Outward';
        else transactionType = 'Waste Disposal';
      }
      else if (m.movementType === 'ADJUSTMENT') transactionType = 'Stock Adjustment';
      else if (m.movementType === 'TRANSFER_IN') transactionType = 'Stock Transfer In';
      else if (m.movementType === 'TRANSFER_OUT') transactionType = 'Stock Transfer Out';
      else if (m.movementType === 'SALES_OUT') transactionType = 'Sales Outward';
      else if (m.movementType === 'RETURN_OUT') transactionType = 'Purchase Return Outward';

      // Operator: resolve createdBy to a name; a bare "system" sentinel or a
      // missing value both mean an automatic transaction, never "unknown".
      const actor = !m.createdBy || m.createdBy.toLowerCase() === 'system'
        ? 'System'
        : (userNameById.get(m.createdBy) || 'Unknown User');

      // Reference: a short human document number instead of the raw
      // referenceId UUID. GRN/franchise-order/return resolve to their real
      // business number; PRODUCTION and PACKAGING don't have one on the
      // Production record itself, so a deterministic PRD-/PKG- short code is
      // derived the same way ProductionService already derives ProductBatch
      // codes (`BATCH-${id.slice(0,8)}`) — display-only, never stored.
      let reference = '';
      if (m.referenceType === 'GRN' && m.referenceId) {
        reference = poNumberByGrnId.get(m.referenceId) || '';
      } else if (m.referenceType === 'FRANCHISE_ORDER' && m.referenceId) {
        reference = orderNumberById.get(m.referenceId) || '';
      } else if ((m.referenceType === 'PURCHASE_RETURN' || m.referenceType === 'RETURN') && m.referenceId) {
        reference = returnNumberById.get(m.referenceId) || '';
      } else if (m.referenceType === 'PRODUCTION' && m.referenceId) {
        reference = `PRD-${m.referenceId.substring(0, 8).toUpperCase()}`;
      } else if (m.referenceType === 'PACKAGING' && m.referenceId) {
        reference = `PKG-${m.referenceId.substring(0, 8).toUpperCase()}`;
      }
      if (!reference && m.batch?.batchNumber) reference = m.batch.batchNumber;
      if (!reference && m.referenceType) reference = m.referenceType.replace(/_/g, ' ');

      // Description: the stored note, but with any raw UUID it happens to
      // embed (older GRN notes wrote "via GRN <uuid>" directly) swapped for
      // the same resolved reference — the note text itself is never rewritten.
      const description = m.note && uuidPattern.test(m.note) && reference
        ? m.note.replace(uuidPattern, reference)
        : (m.note || '');

      return {
        id: m.id,
        date: m.createdAt,
        itemId: m.itemId,
        itemName: m.item.name,
        sku: m.item.sku,
        category: m.item.category,
        unit: m.item.unit,
        transactionType,
        inwardQty: qty > 0 ? qty : 0,
        outwardQty: qty < 0 ? Math.abs(qty) : 0,
        runningBalance: newBal,
        batchId: m.batchId || null,
        batchNumber: m.batch?.batchNumber || null,
        warehouseId: m.warehouseId || null,
        warehouseName: m.warehouse?.name || null,
        unitCost: m.unitCost ?? 0,
        totalValue: Math.abs(qty) * (m.unitCost ?? 0),
        referenceId: m.referenceId || '',
        referenceType: m.referenceType || '',
        reference,
        notes: description,
        actor
      };
    });

    return ledger.reverse();
  }

  // Kept as a thin, backward-compatible alias — existing callers that only
  // ever wanted Raw Material rows still get exactly that.
  static async getRawMaterialLedger(franchiseId: string, itemId?: string) {
    return this.getInventoryLedger(franchiseId, itemId, ItemCategory.RAW_MATERIAL);
  }
}

